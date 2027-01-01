const { openingSe } = require('../utils/setlistVision');
const db = require('../db');
const { normalizeForHash: normalizeText, generateHash } = require('../utils/setlistHash');
const xClient = require('./xClient');
const systemOne = require('./typesafeSystemOne');
const xImageOcr = require('./xImageOcr');

const { XCollectorAbortError } = xClient;

// レート制限用メモリキャッシュ（キーは live_id + クエリ単位）
const lastRunCache = new Map();

// 同一公演×同一クエリの再検索を抑える下限。
//
// live_monitor は 1時間おきに起床するため、ここを 60分ちょうどにすると
// 起床のタイミングが数十秒早いだけで全クエリがスキップされ、
// 実効間隔が2時間になってしまう（2026-08-22 のモンバスで実際に発生）。
// 監視間隔より明確に短くしておくこと。
const RATE_LIMIT_MS = 45 * 60 * 1000;
const SYSTEM_ONE_SKIP_CONFIDENCE = Number(process.env.SYSTEM_ONE_SETLIST_SKIP_CONFIDENCE || 0.86);

// 公式投稿の画像読み取りを同じ投稿で繰り返さないための記録（キーは投稿ID）。
// 下書き化できた投稿は DB の source_post_ids / raw_image_url で重複を防ぐ。
// ここでは「読み取ったがセトリではなかった」「取得・読み取りに失敗した」投稿の再試行間隔を抑える。
const imageAttemptCache = new Map();
// 取得/読み取り失敗は一時的な可能性があるため、次の監視周期（クエリのレート制限と同じ間隔）で再試行する
const IMAGE_RETRY_AFTER_FAILURE_MS = RATE_LIMIT_MS;
// 読み取れたがセトリではなかった画像は1日再読み取りしない（Vision API のコスト対策）
const IMAGE_RETRY_AFTER_RESULT_MS = 24 * 60 * 60 * 1000;

// 曲マスタのキャッシュ（Confidence 計算のたびに全件取得しないため）
const SONG_CACHE_TTL_MS = 5 * 60 * 1000;
let songCache = null;
let songCacheAt = 0;

/**
 * ログを DB に書き込む
 */
async function logToDb(level, message, details = null) {
    try {
        await db.query(
            'INSERT INTO collector_logs (level, message, details) VALUES ($1, $2, $3)',
            [level, message, details ? JSON.stringify(details) : null]
        );
    } catch (err) {
        console.error('Failed to write collector log to DB: details suppressed');
    }
}

/**
 * 曲マスタを取得（5分キャッシュ）
 */
async function loadSongs() {
    if (songCache && Date.now() - songCacheAt < SONG_CACHE_TTL_MS) {
        return songCache;
    }
    const result = await db.query(
        'SELECT id, title, normalized_title FROM songs WHERE deleted_at IS NULL'
    );
    songCache = result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        normalizedTitle: (row.normalized_title || '').toLowerCase().trim(),
        fuzzyKey: normalizeText(row.title),
    }));
    songCacheAt = Date.now();
    return songCache;
}

/**
 * 曲名を曲マスタに突き合わせる
 * 完全一致 → normalized_title 一致 → 記号・空白を落としたファジー一致 の順に試す
 */
function matchSong(title, songs) {
    const raw = (title || '').trim();
    if (!raw) return null;

    const exact = songs.find((s) => s.title === raw);
    if (exact) return exact;

    const normalizedKey = raw.toLowerCase().replace(/\s+/g, ' ').trim();
    const normalized = songs.find((s) => s.normalizedTitle && s.normalizedTitle === normalizedKey);
    if (normalized) {
        // A legacy key can survive a rename. Never attach its old title to the
        // renamed song, including through the fuzzy fallback below.
        const currentKey = normalized.title.toLowerCase().replace(/\s+/g, ' ').trim();
        return currentKey === normalizedKey ? normalized : null;
    }

    const fuzzyKey = normalizeText(raw);
    if (!fuzzyKey) return null;
    return songs.find((s) => s.fuzzyKey && s.fuzzyKey === fuzzyKey) || null;
}

/**
 * 抽出した曲名リストを parsed_json 形式へ変換する
 * 曲マスタに一致した場合は song_id を持たせ、不明曲は song_id: null（管理画面で要確認）
 */
async function buildParsedSongs(titles, se = null) {
    let songs = [];
    try {
        songs = await loadSongs();
    } catch (err) {
        console.warn('[Collector] 曲マスタの取得に失敗しました: details suppressed');
    }

    return titles.map((originalTitle, index) => {
        const title = index === 0 && se ? se : originalTitle;
        const matched = songs.length > 0 ? matchSong(title, songs) : null;
        return {
            position: index + (se ? 0 : 1),
            title,
            song_id: matched ? matched.id : null,
            matched_title: matched ? matched.title : null,
        };
    });
}

// フェス・イベントは持ち時間が短く曲数が少ない。
// 本番DB実績では FESTIVAL が平均8.9曲・最小6曲、ONEMAN は平均21.0曲・最小10曲。
const SHORT_SET_TYPES = new Set(['FESTIVAL', 'EVENT']);
const MIN_SONGS_SHORT_SET = 5;
const MIN_SONGS_DEFAULT = 10;

// UVERworld の曲がこの割合を下回るセトリは対象外とする。
// 同じフェスに出演した他アーティストのセトリが同一クエリで大量に引っかかるため。
const MIN_SONG_MATCH_RATE = 0.3;
const OFFICIAL_X_USER_IDS = new Set([
    '150742452', // UVERworld Staff (@UVERworld_dR2)
    ...String(process.env.OFFICIAL_X_USER_IDS || '').split(',').map((id) => id.trim()).filter(Boolean),
]);

function isOfficialSource(post) {
    return Boolean(post?.author_id && OFFICIAL_X_USER_IDS.has(String(post.author_id)));
}

// ライブ情報のキャッシュ（1回の collect 内で同じライブを何度も引かない）
const liveCache = new Map();

/**
 * live_id からライブ情報を取得する
 * 特定できない場合は null（呼び出し側は保守的な既定値を使う）
 */
async function getLive(liveId) {
    if (!liveId) return null;
    if (liveCache.has(liveId)) return liveCache.get(liveId);

    let live = null;
    try {
        const result = await db.query(
            'SELECT id, date::text AS date, venue, tour_name, type, timezone FROM lives WHERE id = $1',
            [liveId]
        );
        live = result.rows[0] ?? null;
    } catch (err) {
        console.warn('[Collector] ライブ情報の取得に失敗しました: details suppressed');
    }
    liveCache.set(liveId, live);
    return live;
}

/**
 * 公演種別ごとの最低曲数
 * 種別が不明な場合は、ノイズを拾わないよう厳しい方（10曲）に倒す
 */
function minSongsForType(liveType) {
    return SHORT_SET_TYPES.has(liveType) ? MIN_SONGS_SHORT_SET : MIN_SONGS_DEFAULT;
}

/**
 * 投稿日時とテキストから live_id を推定する
 */
async function estimateLiveId(text, postDate) {
    try {
        const dateStr = postDate instanceof Date
            ? postDate.toISOString().split('T')[0]
            : String(postDate).split('T')[0];

        // その日のライブを取得
        const lives = await db.query('SELECT * FROM lives WHERE date = $1', [dateStr]);
        if (lives.rows.length === 0) return null;
        if (lives.rows.length === 1) return lives.rows[0].id; // 1件なら確定(可能性大)

        // 複数ある場合は会場名でマッチング
        for (const live of lives.rows) {
            if (!live.venue) continue;
            if (text.includes(live.venue) || text.includes(live.venue.replace('Zepp ', ''))) {
                return live.id;
            }
        }
    } catch (err) {
        console.error('Live ID estimation error: details suppressed');
    }
    return null;
}

/**
 * X (Twitter) から投稿を取得する
 * 実体は twitter-cli アダプタ（services/xClient.js）
 */
async function getPosts(query, limit = 20) {
    return xClient.getPosts(query, limit);
}

/**
 * 対象公演をプロンプトに埋め込む文面を組み立てる
 */
function buildLiveContext(live) {
    if (!live) return '';

    const dateStr = live.date instanceof Date
        ? live.date.toISOString().split('T')[0]
        : String(live.date || '').split('T')[0];
    const parts = [
        dateStr && `日付: ${dateStr}`,
        live.venue && `会場: ${live.venue}`,
        live.tour_name && `公演名: ${live.tour_name}`,
    ].filter(Boolean);
    if (parts.length === 0) return '';

    return `
対象公演は以下です。この公演のセットリストでなければ is_setlist を false にしてください。
${parts.join('\n')}
投稿に別の日付・会場・公演名が明記されている場合は、たとえ UVERworld のセットリストであっても false にしてください。
`;
}

/**
 * 対象公演より前の日付に投稿されたセトリを、連日公演へ誤って結び付けない。
 * 公演後の深夜投稿は許可するため、上限ではなく「公演日より前」だけを除外する。
 */
function isPostBeforeLive(postedAt, live) {
    if (!postedAt || !live?.date) return false;

    const postedDate = new Date(postedAt);
    if (Number.isNaN(postedDate.getTime())) return false;

    let timezone = live.timezone || 'Asia/Tokyo';
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(postedDate);
    } catch {
        timezone = 'Asia/Tokyo';
    }
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(postedDate);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    const localPostDate = `${values.year}-${values.month}-${values.day}`;
    const liveDate = live.date instanceof Date
        ? live.date.toISOString().split('T')[0]
        : String(live.date).split('T')[0];

    return localPostDate < liveDate;
}

function getPostTimestamp(post) {
    const explicit = new Date(post?.posted_at);
    if (post?.posted_at && !Number.isNaN(explicit.getTime())) return explicit.toISOString();

    try {
        if (!post?.post_id || !/^\d+$/.test(String(post.post_id))) return null;
        const timestamp = (BigInt(post.post_id) >> 22n) + 1288834974657n;
        const derived = new Date(Number(timestamp));
        return Number.isNaN(derived.getTime()) ? null : derived.toISOString();
    } catch {
        return null;
    }
}

function buildSetlistClassificationState(text, live = null) {
    return {
        task: 'Classify whether this X post should be sent to a slower setlist extraction model.',
        artist: 'UVERworld',
        targetLive: live ? buildLiveContext(live).trim() : null,
        postText: text,
    };
}

/**
 * TypeSafe System One / Jev が設定されている場合だけ、GPT 抽出前に軽量分類する。
 * 高確信で「セトリではない」と判断できる投稿だけ捨て、迷うものは従来の GPT 判定へ流す。
 */
async function preclassifySetlistPost(text, live = null) {
    if (!systemOne.isEnabled()) {
        return { enabled: false, shouldSkip: false };
    }

    try {
        const result = await systemOne.askChoice(
            'setlist_post_type',
            buildSetlistClassificationState(text, live),
            [
                'Classify the X post for UVERworld setlist collection.',
                'Pick actual_setlist only when the post appears to record songs actually performed in order.',
                'If it is a prediction, wish list, impression-only post, playlist, other artist setlist, or unrelated content, choose the matching non-setlist category.',
                'When unsure, choose unclear so the slower extraction model can review it.',
            ].join('\n'),
            {
                actual_setlist: 'A real UVERworld setlist record with multiple performed songs in order.',
                prediction_or_wishlist: 'A setlist prediction, wish list, expectation, or songs the author wants to hear.',
                impression_only: 'Live impressions or comments without a usable ordered setlist.',
                other_artist_or_wrong_live: 'A different artist, different live date, different venue, or otherwise wrong target performance.',
                playlist_or_media: 'A Spotify, Apple Music, YouTube, or other media playlist rather than a live setlist record.',
                unrelated: 'Not useful for UVERworld setlist collection.',
                unclear: 'Ambiguous enough that a slower extractor should inspect it.',
            }
        );

        const nonSetlistChoices = new Set([
            'prediction_or_wishlist',
            'impression_only',
            'other_artist_or_wrong_live',
            'playlist_or_media',
            'unrelated',
        ]);
        const confidence = typeof result.confidence === 'number' ? result.confidence : 0;
        const shouldSkip = nonSetlistChoices.has(result.choice) && confidence >= SYSTEM_ONE_SKIP_CONFIDENCE;

        return {
            enabled: true,
            shouldSkip,
            category: result.choice,
            confidence,
            probabilities: result.probabilities,
        };
    } catch (err) {
        await logToDb('warn', 'System One preclassification failed', {
            error: 'details suppressed',
        });
        return { enabled: true, shouldSkip: false, error: 'details suppressed' };
    }
}

/**
 * GPT判定
 * セトリ予想・願望・感想のみの投稿を除外させる（仕様 §6）
 *
 * @param {object|null} live 対象公演。渡すと「その公演のものか」も判定させる
 */
async function identifySetlist(text, live = null) {
    try {
        const OpenAI = (await import('openai')).default;
        const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

        const prompt = `以下のX(Twitter)投稿が、実際に開催されたUVERworldのライブで演奏されたセットリストの記録か判定してください。
演奏された曲のみを演奏順に抽出し、JSONで返してください。
${buildLiveContext(live)}
is_setlist を false にする例:
- セトリ予想・願望（「〇〇やってほしい」「予想」「聴きたい」等）
- ライブの感想のみで曲順の記載がないもの
- 過去公演の振り返りや、日付が明示的に別公演のもの
- Spotify/Apple Music 等のプレイリスト
- UVERworld 以外のアーティストのセットリスト。
  フェスでは同じ会場の別アーティストのセトリが紛れ込みやすいので特に注意すること。
  曲名に UVERworld の楽曲が含まれない場合は false にすること。

is_setlist を true にする例:
- 番号付き・箇条書きで演奏曲が並んでいるもの
- 「本日のセトリ」「今日のセットリスト」等の明確な記載があるもの

出力形式:
{ "is_setlist": boolean, "songs": ["曲名1", "曲名2", ...] }`;

        const response = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: `${prompt}\n\n投稿:\n${text}` }],
            response_format: { type: "json_object" },
            temperature: 0.1
        });

        const parsed = JSON.parse(response.choices[0].message.content);
        return {
            is_setlist: Boolean(parsed.is_setlist),
            songs: Array.isArray(parsed.songs) ? parsed.songs : [],
        };
    } catch (err) {
        await logToDb('error', 'GPT identification failed', { error: 'details suppressed' });
        return { is_setlist: false, songs: [] };
    }
}

/**
 * 信頼度計算（仕様 §9 の重み付け）
 *
 *   楽曲DB一致率   40%
 *   曲数の妥当性   20%
 *   複数投稿一致   20%
 *   ノイズの少なさ 20%
 *
 * 仕様の「曲順の一貫性 10%」は単一投稿からは判定できないため、
 * ノイズ判定に統合して 20% としている。
 *
 * @param {Array} parsedSongs buildParsedSongs() の戻り値
 * @param {string|null} liveType 公演種別。フェス・イベントは曲数の期待値が異なる
 */
function calculateConfidence(parsedSongs, duplicateCount = 1, rawText = '', liveType = null, officialSource = false) {
    const total = parsedSongs.length;
    if (total === 0) return 0;

    // 楽曲DB一致率
    const matchRate = parsedSongs.filter((s) => s.song_id).length / total;
    let score = matchRate * 0.4;

    // 曲数の妥当性（本番DB実績: FESTIVAL は 6〜17曲、ワンマン系は 10〜28曲）
    if (SHORT_SET_TYPES.has(liveType)) {
        if (total >= 5 && total <= 18) score += 0.2;
        else if (total >= 3) score += 0.1;
    } else if (total >= 15 && total <= 30) score += 0.2;
    else if (total >= 10) score += 0.15;
    else if (total >= 5) score += 0.08;

    // 複数投稿一致
    if (duplicateCount >= 5) score += 0.2;
    else if (duplicateCount >= 3) score += 0.15;
    else if (duplicateCount >= 2) score += 0.1;

    // ノイズの少なさ
    const noiseMatches = rawText.match(/[!?#$%^]/g);
    if (!noiseMatches) score += 0.2;
    else if (noiseMatches.length <= 15) score += 0.1;

    // 公式アカウントはXの固定ユーザーIDで判定する。表示名・ハンドル名は改名や偽装が可能なため使わない。
    if (officialSource) score += 0.2;

    return Math.max(0, Math.min(1, Number(score.toFixed(2))));
}

/**
 * 投稿本文からセットリストを抽出する（従来の文字投稿の経路）
 *
 * @returns {Promise<{songs: string[], rawText: string, noiseText: string, imageUrl: null}|null>}
 */
async function extractFromPostText(post, inputLive) {
    if (!post.text || !post.text.trim()) return null;

    const preclassification = await module.exports.preclassifySetlistPost(post.text, inputLive);
    if (preclassification.shouldSkip) {
        console.log(
            `[Collector] System One skipped post: category=${preclassification.category}, confidence=${preclassification.confidence}`
        );
        return null;
    }

    const result = await module.exports.identifySetlist(post.text, inputLive);
    console.log(`[Collector] GPT Result: is_setlist=${result.is_setlist}, songs=${result.songs?.length}`);

    if (!result.is_setlist) {
        console.log(`[Collector] Skipping (not a setlist)`);
        return null;
    }
    return { songs: result.songs, rawText: post.text, noiseText: post.text, imageUrl: null };
}

/**
 * 公式投稿の画像を読み取れる状態か（公式アカウントかつ許可した画像CDNの写真がある）
 * 非公式投稿の画像は外部の Vision API へ送らない。
 */
function canReadPostImages(post) {
    return isOfficialSource(post) && xImageOcr.selectImageUrls(post.image_urls).length > 0;
}

/**
 * 公式投稿の添付画像からセットリストを抽出する
 *
 * 失敗しても例外にせず null を返し、同じ回の他の投稿の収集を続ける。
 * URL・画像・読み取り結果はログへ出さず、失敗理由は固定コードだけを残す。
 *
 * @returns {Promise<{songs: string[], rawText: string, noiseText: string, imageUrl: string}|null>}
 */
async function extractFromPostImages(post, live, stats) {
    if (!isOfficialSource(post)) return null;
    const imageUrls = xImageOcr.selectImageUrls(post.image_urls);
    if (imageUrls.length === 0) return null;

    const attempt = imageAttemptCache.get(post.post_id);
    if (attempt && Date.now() < attempt.retryAt) {
        console.log('[Collector] Skipping image OCR (recently attempted)');
        return null;
    }

    // 同じ投稿・同じ画像から作った下書きがあれば Vision を呼ばない（二重下書き・再課金の防止）
    const existing = await db.query(
        `SELECT id FROM raw_setlists
         WHERE $1 = ANY(COALESCE(source_post_ids, ARRAY[]::TEXT[]))
            OR raw_image_url = ANY($2::TEXT[])
         LIMIT 1`,
        [post.post_id, imageUrls]
    );
    if (existing.rows.length > 0) {
        console.log(`[Collector] Skipping image OCR (already drafted as #${existing.rows[0].id})`);
        return null;
    }

    stats.imageOcr++;
    const result = await xImageOcr.extractSetlistFromImages(imageUrls, buildLiveContext(live));

    if (result.status !== 'ok') {
        stats.imageErrors++;
        imageAttemptCache.set(post.post_id, { retryAt: Date.now() + IMAGE_RETRY_AFTER_FAILURE_MS });
        console.warn(`[Collector] Image OCR failed: ${result.status}`);
        await logToDb('warn', 'X image OCR failed', {
            liveId: Number.isInteger(live?.id) ? live.id : null,
            status: result.status,
            reason: result.reason ?? null,
        });
        return null;
    }

    console.log(`[Collector] Image OCR Result: is_setlist=${result.is_setlist}, songs=${result.songs.length}`);
    if (!result.is_setlist || result.songs.length === 0) {
        imageAttemptCache.set(post.post_id, { retryAt: Date.now() + IMAGE_RETRY_AFTER_RESULT_MS });
        return null;
    }

    const songsText = result.songs.join('\n');
    const rawText = [post.text?.trim(), `[画像から読み取り]\n${songsText}`].filter(Boolean).join('\n\n');
    return { songs: result.songs, rawText, noiseText: songsText, imageUrl: result.imageUrls[0] };
}

/**
 * 収集器のメイン処理
 *
 * @throws {XCollectorAbortError} レート制限・認証エラー時（呼び出し側は残りのクエリを中止する）
 * @returns {number} 新規作成したドラフト数
 */
async function collect(query, inputLiveId = null, runId = null) {
    // レート制限チェック（同一ライブ × 同一クエリで 1 時間に 1 回）
    const now = Date.now();
    const cacheKey = `${inputLiveId ?? 'any'}::${query}`;
    if (lastRunCache.has(cacheKey) && (now - lastRunCache.get(cacheKey) < RATE_LIMIT_MS)) {
        const elapsedMin = Math.round((now - lastRunCache.get(cacheKey)) / 60000);
        console.log(`[Rate Limit] Skipping collection`);
        // 黙って return すると記録が残らず、収集が回っていないことに気付けない
        await logToDb('info', 'X collection skipped (rate limit)', {
            liveId: Number.isInteger(inputLiveId) ? inputLiveId : null, elapsedMin,
        });
        return 0;
    }
    lastRunCache.set(cacheKey, now);

    const stats = {
        liveId: Number.isInteger(inputLiveId) ? inputLiveId : null,
        runId,
        fetched: 0, candidates: 0, lowMatch: 0, created: 0, grouped: 0, errors: 0,
        imageOcr: 0, imageErrors: 0,
    };

    let posts;
    try {
        // 内部関数をモック可能にするため exports を経由
        posts = await module.exports.getPosts(query);
    } catch (err) {
        stats.errors++;
        await logToDb(
            err instanceof XCollectorAbortError ? 'warn' : 'error',
            'X post fetch failed',
            { ...stats, error: 'details suppressed' }
        );
        // レート制限・認証エラーは呼び出し側で収集全体を打ち切らせる
        if (err instanceof XCollectorAbortError) throw err;
        return 0;
    }

    stats.fetched = posts.length;
    console.log(`[Collector] Found ${posts.length} posts to process`);

    for (const post of posts) {
        try {
            // リツイートは本文が原投稿と同一なため、複数投稿一致の加点を水増ししてしまう
            if (post.is_retweet) {
                console.log('[Collector] Skipping retweet');
                continue;
            }

            // 対象ライブが分かっていれば、その公演のセトリかを GPT にも判定させる
            const inputLive = inputLiveId ? await getLive(inputLiveId) : null;

            console.log('[Collector] Processing post');
            const postTimestamp = getPostTimestamp(post);
            if (inputLive && isPostBeforeLive(postTimestamp, inputLive)) {
                console.log(`[Collector] Skipping post before target live: ${postTimestamp}`);
                continue;
            }
            // 公演の特定は本文・画像どちらの経路でも使うため、必要になった時点で1回だけ行う
            let resolvedLive = null;
            const resolveLive = async () => {
                if (!resolvedLive) {
                    const liveId = inputLiveId || await estimateLiveId(post.text, post.posted_at || new Date());
                    console.log(`[Collector] Estimated Live ID: ${liveId}`);
                    const live = inputLive || await getLive(liveId);
                    const liveType = live?.type ?? null;
                    resolvedLive = { liveId, live, liveType, minSongs: minSongsForType(liveType) };
                }
                return resolvedLive;
            };
            const hasEnoughSongs = async (extracted) => {
                const { liveType, minSongs } = await resolveLive();
                // 公式IDの本文で明示的にセトリと示す短尺記録だけ8曲を許可する。
                // 画像と非公式投稿は従来の公演種別ごとの基準を維持する。
                const required = isOfficialSource(post) && !extracted.imageUrl &&
                    /Setlist|セトリ|セットリスト/i.test(post.text || '')
                    ? Math.min(minSongs, 8) : minSongs;
                const songCount = extracted.songs.length - Number(Boolean(extracted.imageUrl && openingSe(extracted.songs[0])));
                if (songCount >= required) return true;
                console.log(`[Collector] Skipping (${songCount} songs < ${required} for type=${liveType ?? 'unknown'})`);
                return false;
            };

            let extraction = await extractFromPostText(post, inputLive);
            if (extraction && !(await hasEnoughSongs(extraction))) {
                extraction = null;
            }

            // 本文に曲順がない公式投稿（御礼・プレイリスト案内のみ等）は、添付画像のセトリを読み取る
            if (!extraction && canReadPostImages(post)) {
                const { live } = await resolveLive();
                extraction = await module.exports.extractFromPostImages(post, live, stats);
                if (extraction && !(await hasEnoughSongs(extraction))) {
                    extraction = null;
                }
            }
            if (!extraction) continue;

            const { liveId, liveType } = await resolveLive();

            // 曲マスタ一致率での足切り。
            // 同じフェスに出演した他アーティストのセトリが同一クエリで引っかかるため、
            // UVERworld の曲が一定割合含まれないものは対象外とする。
            const se = extraction.imageUrl ? openingSe(extraction.songs[0]) : null;
            const parsedSongs = await buildParsedSongs(extraction.songs, se);
            const tracks = se ? parsedSongs.slice(1) : parsedSongs;
            const matchRate = tracks.filter((s) => s.song_id).length / tracks.length;
            if (matchRate < MIN_SONG_MATCH_RATE) {
                stats.lowMatch++;
                console.log(`[Collector] Skipping (曲マスタ一致率 ${Math.round(matchRate * 100)}% < ${MIN_SONG_MATCH_RATE * 100}%)`);
                continue;
            }

            const songsText = extraction.songs.join('\n');
            const hash = generateHash(songsText);

            // 同一投稿を別の検索語や再実行で取得し、抽出表記が揺れても下書きを増やさない。
            if (post.post_id) {
                const alreadyDrafted = await db.query(
                    `SELECT raw_text_hash FROM raw_setlists
                     WHERE live_id = $1 AND $2 = ANY(COALESCE(source_post_ids, ARRAY[]::TEXT[]))
                     LIMIT 1`,
                    [liveId, post.post_id]
                );
                if (alreadyDrafted.rows.length > 0 && alreadyDrafted.rows[0].raw_text_hash !== hash) continue;
            }
            stats.candidates++;

            // 重複チェック & グルーピング
            const existing = await db.query(
                'SELECT id, duplicate_count, source_urls, source_post_ids, official_setlist FROM raw_setlists WHERE raw_text_hash = $1 AND live_id = $2',
                [hash, liveId]
            );

            if (existing.rows.length > 0) {
                const draft = existing.rows[0];
                const knownPostIds = draft.source_post_ids || [];

                // 別クエリで同じ投稿を再取得した場合はカウントしない
                if (knownPostIds.includes(post.post_id)) {
                    if (!draft.official_setlist && isOfficialSource(post)) {
                        const officialConfidence = calculateConfidence(
                            parsedSongs, draft.duplicate_count || 1, extraction.noiseText, liveType, true
                        );
                        await db.query(
                            `UPDATE raw_setlists
                             SET official_setlist = true, confidence = $1, updated_at = NOW()
                             WHERE id = $2`,
                            [officialConfidence, draft.id]
                        );
                        console.log(`[Grouping] Upgraded Draft #${draft.id} to official source`);
                    }
                    console.log(`[Grouping] Post already counted in Draft #${draft.id}`);
                    continue;
                }

                const newCount = (draft.duplicate_count || 1) + 1;
                const officialSetlist = Boolean(draft.official_setlist || isOfficialSource(post));
                const newConfidence = calculateConfidence(parsedSongs, newCount, extraction.noiseText, liveType, officialSetlist);

                await db.query(
                    `UPDATE raw_setlists
                     SET duplicate_count = $1,
                         confidence = $2,
                         official_setlist = $3,
                         source_urls = array_append(COALESCE(source_urls, ARRAY[]::TEXT[]), $4),
                         source_post_ids = array_append(COALESCE(source_post_ids, ARRAY[]::TEXT[]), $5),
                         raw_image_url = COALESCE(raw_image_url, $7),
                         updated_at = NOW()
                     WHERE id = $6`,
                    [newCount, newConfidence, officialSetlist, post.post_url, post.post_id, draft.id, extraction.imageUrl]
                );
                stats.grouped++;
                console.log(`[Grouping] Updated Draft #${draft.id} (Count: ${newCount})`);
                continue;
            }

            // 新規作成
            const officialSetlist = isOfficialSource(post);
            const confidence = calculateConfidence(parsedSongs, 1, extraction.noiseText, liveType, officialSetlist);

            console.log(`[Collector] Creating new draft with live_id=${liveId}`);
            const insertResult = await db.query(
                `INSERT INTO raw_setlists (live_id, source, raw_text, raw_image_url, parsed_json, status, source_url, source_urls, source_post_ids, raw_text_hash, confidence, duplicate_count, official_setlist)
                 VALUES ($1, 'x', $2, $3, $4, 'pending', $5, $6, $7, $8, $9, 1, $10)
                 RETURNING *`,
                [
                    liveId,
                    extraction.rawText,
                    extraction.imageUrl,
                    JSON.stringify(parsedSongs),
                    post.post_url,
                    [post.post_url],
                    [post.post_id],
                    hash,
                    confidence,
                    officialSetlist,
                ]
            );

            // 個別のLINE通知はここでは送らない。
            // 1公演で最大5クエリ投げるため通知が溢れるので、
            // live_monitor 側で公演ごとに1通へまとめる。
            stats.created++;
        } catch (postErr) {
            stats.errors++;
            console.error('[Collector] Post processing error: details suppressed');
            await logToDb('error', 'Post processing error', { error: 'details suppressed' });
        }
    }

    // 仕様 §11: 実行ごとに取得件数・候補数・作成数を残す
    await logToDb(stats.errors > 0 || stats.imageErrors > 0 ? 'warn' : 'info', 'X collection finished', stats);
    return stats.created;
}

/**
 * テスト用: レート制限キャッシュと曲マスタキャッシュを初期化する
 */
function _resetCaches() {
    lastRunCache.clear();
    liveCache.clear();
    imageAttemptCache.clear();
    songCache = null;
    songCacheAt = 0;
}

module.exports = {
    collect,
    identifySetlist,
    preclassifySetlistPost,
    extractFromPostImages,
    canReadPostImages,
    getPosts,
    calculateConfidence,
    buildParsedSongs,
    matchSong,
    minSongsForType,
    buildLiveContext,
    isPostBeforeLive,
    isOfficialSource,
    getPostTimestamp,
    MIN_SONG_MATCH_RATE,
    XCollectorAbortError,
    _resetCaches,
};

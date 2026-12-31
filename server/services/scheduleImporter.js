const axios = require('axios');
const db = require('../db');
const { rollback } = require('../utils/dbConnection');
const { normalizeVenueName } = require('../utils/songTranslations');
const { notifyAdmins } = require('../utils/pushNotification');
const { buildOfficialCandidates, saveMetadataCandidates } = require('./liveMetadataCandidates');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezonePlugin = require('dayjs/plugin/timezone');

dayjs.extend(utc);
dayjs.extend(timezonePlugin);

/**
 * UVERworld 公式サイトのスケジュールから、出演予定の公演を取り込む。
 *
 * セトリ収集 (services/collector.js) とは別系統。
 * こちらは「出演情報が解禁されたら lives に公演を追加する」ことが目的で、
 * 解禁のタイミングが読めないため1日1回程度の低頻度で回す。
 *
 * 情報源: https://www.uverworld.jp/schedule/list/
 *   一覧ページはサーバーレンダリングで、1件が次の構造になっている。
 *     <li class="category--18 live03">
 *       <a href="/schedule/detail/3186">
 *         <p class="date date--event">2026.08.15<span class="week">[SAT]</span></p>
 *         <p class="cate">EVENT</p>
 *         <p class="tit">RISING SUN ROCK FESTIVAL 2026 in EZO</p>
 *   会場は一覧に無いため、詳細ページ /schedule/detail/<id> から取得する。
 *
 * ソニーミュージックの JSON API
 * (https://www.sonymusic.co.jp/json/v2/artist/UVERworld/live/...) も存在するが、
 * 2023年のツアー1件しか返らず日程が空のため使わない。
 */

const BASE_URL = 'https://www.uverworld.jp';
const LIST_URL = `${BASE_URL}/schedule/list/`;
const NEWS_URL = `${BASE_URL}/news/`;
const SOURCE_NAME = 'uverworld.jp';
const REQUEST_TIMEOUT_MS = 15 * 1000;
const DETAIL_INTERVAL_MS = 1000; // 詳細ページの連続取得を避ける

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';

// 一覧のカテゴリ。ライブ関連のみ取り込み、TICKET/RELEASE/TV 等は対象外
const LIVE_CATEGORIES = new Set(['TOUR', 'EVENT']);
const LIVE_NEWS_TITLE = /(【(?:LIVE|フェス|ライブ|LIVE・対バン)】|出演決定|公演開催決定|VS シリーズ.*開催決定)/i;
const EXCLUDED_NEWS_TITLE = /(開催についてのご案内|グッズ|放送|配信)/;

async function logToDb(level, message, details = null) {
    try {
        await db.query(
            'INSERT INTO collector_logs (level, message, details) VALUES ($1, $2, $3)',
            [level, message, details ? JSON.stringify(details) : null]
        );
    } catch (err) {
        console.error('Failed to write schedule importer log:', err);
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripTags(html) {
    return (html || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

async function fetchHtml(url) {
    const res = await axios.get(url, {
        timeout: REQUEST_TIMEOUT_MS,
        headers: { 'User-Agent': USER_AGENT },
        responseType: 'text',
    });
    return res.data;
}

/**
 * 一覧ページの HTML から公演エントリを抽出する
 *
 * @returns {{sourceId: string, date: string, category: string, title: string, detailUrl: string}[]}
 */
function parseScheduleList(html) {
    const entries = [];
    // <li> 単位で切り出してから中身を拾う（項目間の取り違えを防ぐ）
    const itemRe = /<li[^>]*class="category--\d+[^"]*"[\s\S]*?<\/li>/g;

    for (const block of html.match(itemRe) || []) {
        const idMatch = block.match(/href="\/schedule\/detail\/(\d+)"/);
        const dateMatch = block.match(/(\d{4})\.(\d{2})\.(\d{2})/);
        const catMatch = block.match(/<p class="cate">([\s\S]*?)<\/p>/);
        const titleMatch = block.match(/<p class="tit">([\s\S]*?)<\/p>/);
        if (!idMatch || !dateMatch || !titleMatch) continue;

        const category = catMatch ? stripTags(catMatch[1]) : '';
        if (!LIVE_CATEGORIES.has(category)) continue;

        entries.push({
            sourceId: idMatch[1],
            date: `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`,
            category,
            title: stripTags(titleMatch[1]),
            detailUrl: `${BASE_URL}/schedule/detail/${idMatch[1]}`,
        });
    }
    return entries;
}

/**
 * 公式サイトの「次月」リンクを取り出す。
 * 一覧は現在月だけを返すため、今後の発表分も取り込めるよう月送りする。
 */
function parseNextMonthUrl(html) {
    const match = (html || '').match(/<li[^>]*class="[^"]*next[^"]*"[^>]*>[\s\S]*?onclick="return send\('list',\s*(\d{4}),\s*(\d{1,2})\);"/i);
    if (!match) return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    return `${BASE_URL}/schedule/list/${year}/${String(month).padStart(2, '0')}/`;
}

/**
 * ニュース一覧から、公演発表と思われる記事だけを抽出する。
 * 公演日はニュース公開日ではなく、詳細本文から別途取得する。
 */
function parseNewsList(html) {
    const entries = [];
    const itemRe = /<li[^>]*class="[^"]*clearfix[^"]*"[^>]*>[\s\S]*?<\/li>/g;

    for (const block of html.match(itemRe) || []) {
        const idMatch = block.match(/href="\/news\/detail\/(\d+)"/);
        const titleMatch = block.match(/<p class="tit">([\s\S]*?)<\/p>/);
        const publishedMatch = block.match(/<p class="date">(\d{4})\.(\d{2})\.(\d{2})<\/p>/);
        if (!idMatch || !titleMatch || !publishedMatch) continue;

        const title = stripTags(titleMatch[1]);
        // チケットのみの告知は特設日程を持つ【LIVE】記事に限って候補にする。
        if (!LIVE_NEWS_TITLE.test(title) || EXCLUDED_NEWS_TITLE.test(title)
            || (/チケット/.test(title) && !/^【LIVE】/i.test(title))) continue;

        entries.push({
            sourceId: `news:${idMatch[1]}`,
            publishedDate: `${publishedMatch[1]}-${publishedMatch[2]}-${publishedMatch[3]}`,
            category: /フェス|festival/i.test(title) ? 'NEWS_FESTIVAL' : 'NEWS',
            title: title.replace(/^【[^】]+】\s*/, '').replace(/(?:出演|開催)決定.*$/, '').trim(),
            ticketNotice: /チケット/.test(title),
            detailUrl: `${BASE_URL}/news/detail/${idMatch[1]}`,
        });
    }
    return entries;
}

function parseNewsEventDate(text, publishedDate) {
    const publishedYear = Number((publishedDate || '').slice(0, 4));
    const appearance = text.match(/UVERworldの出演(?:日)?は[^\d]{0,15}(\d{1,2})月(\d{1,2})日/i);
    if (appearance && publishedYear) {
        return `${publishedYear}-${appearance[1].padStart(2, '0')}-${appearance[2].padStart(2, '0')}`;
    }

    const fullDate = text.match(/(20\d{2})年\s*(\d{1,2})月\s*(\d{1,2})日/)
        || text.match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})/);
    if (!fullDate) return null;
    return `${fullDate[1]}-${fullDate[2].padStart(2, '0')}-${fullDate[3].padStart(2, '0')}`;
}

function parseNewsVenue(text, date) {
    const labelled = text.match(/(?:会場|開催地|場所)\s*[：:]?\s*([^\n]{2,80})/i);
    if (labelled) return labelled[1].trim();

    const [year, month, day] = date.split('-').map(Number);
    const datePattern = new RegExp(
        `(?:${year}年\\s*)?${month}月\\s*${day}日(?:\\([^)]*\\)|（[^）]*）)?\\s*([^\\n]{2,60}?)(?=\\s*(?:\\d{1,2}[:：]|OPEN|開場|START|開演|$))`,
        'i'
    );
    const afterDate = text.match(datePattern);
    if (afterDate) return afterDate[1].trim();

    const shortDate = text.match(new RegExp(`${month}\/${day}\\s+([^\\n]{2,60}?)にて`, 'i'));
    return shortDate ? shortDate[1].trim() : null;
}

/**
 * ニュース本文から公演日・会場・開演時刻を取り出す。
 * 日付が確定できない予告記事は登録対象にしない。
 */
function parseNewsDetail(entry, html) {
    const articleMatch = (html || '').match(/<div class="txt">([\s\S]*?)<\/div>/i);
    if (!articleMatch) return null;

    const text = articleMatch[1]
        .replace(/<br\s*\/?\s*>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/⽉/g, '月')
        .replace(/⽇/g, '日')
        .replace(/[ \t]+/g, ' ')
        .trim();
    const date = parseNewsEventDate(text, entry.publishedDate);
    if (!date) return null;

    const venue = parseNewsVenue(text, date);
    const start = text.match(/(\d{1,2})[:：](\d{2})\s*開演/i)
        || text.match(/(\d{1,2})[:：](\d{2})\s*START/i)
        || text.match(/START\s*[：:]?\s*(\d{1,2})[:：](\d{2})/i)
        || text.match(/開演\s*[：:]\s*(\d{1,2})[:：](\d{2})/i);
    const performanceTitle = start ? `${entry.title} ${start[1]}:${start[2]}開演` : entry.title;

    return {
        ...entry,
        date,
        venue,
        performanceTitle,
    };
}

/** 日程を本文に持たない発表から、公式サイト内の特設ページだけをたどる。 */
function parseNewsFeatureUrls(html) {
    const article = (html || '').match(/<div class="txt">([\s\S]*?)<\/div>/i)?.[1] || '';
    const urls = new Set();
    for (const match of article.matchAll(/href="([^"]+)"/gi)) {
        try {
            const url = new URL(match[1].replace(/&amp;/g, '&'), BASE_URL);
            if (url.origin === BASE_URL && /^\/feature\/(?!ticket_)[\w-]+\/?$/.test(url.pathname)) {
                urls.add(`${BASE_URL}${url.pathname}`);
            }
        } catch { /* 不正なリンクは取り込まない */ }
    }
    return [...urls].slice(0, 3);
}

/** 特設ページの scheduleList から、日付・会場・開演が揃った行だけを抽出する。 */
function parseFeatureSchedule(entry, featureUrl, html) {
    const listMatch = (html || '').match(/<ul[^>]*class="[^"]*scheduleList[^"]*"[^>]*>([\s\S]*?)<\/ul>/i);
    if (!listMatch) return [];
    const list = listMatch[1];

    const headings = [...html.slice(0, listMatch.index).matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/gi)];
    const heading = stripTags(headings.at(-1)?.[1]);
    const title = heading || entry.title.replace(/\s*※.*$/, '');
    const initialYear = Number(title.match(/20\d{2}/)?.[0]);
    if (!initialYear) return [];

    const entries = [];
    let year = initialYear;
    let previousMonth = 0;
    for (const row of list.match(/<li\b[^>]*>[\s\S]*?<\/li>/gi) || []) {
        const venueCell = row.match(/<td[^>]*class="venue"[^>]*>([\s\S]*?)<\/td>/i)?.[1] || '';
        const dateMatch = venueCell.match(/<span[^>]*class="date"[^>]*>\s*(\d{1,2})\.(\d{1,2})\s*<\/span>/i);
        const venue = stripTags(venueCell.match(/<span[^>]*class="venuename"[^>]*>([\s\S]*?)<\/span>/i)?.[1]);
        const note = stripTags(venueCell.match(/<span[^>]*class="subTit"[^>]*>([\s\S]*?)<\/span>/i)?.[1]);
        const timeCell = row.match(/<td[^>]*class="openstart"[^>]*>([\s\S]*?)<\/td>/i)?.[1] || '';
        const start = stripTags(timeCell).match(/(\d{1,2}):(\d{2})\s*START/i);
        if (!dateMatch || !venue || !start || Number(start[1]) > 23 || Number(start[2]) > 59) continue;

        const month = Number(dateMatch[1]);
        const day = Number(dateMatch[2]);
        if (month < 1 || month > 12) continue;
        let rowYear = year;
        if (previousMonth >= 10 && month <= 3) rowYear++;
        const date = `${rowYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const parsedDate = new Date(`${date}T00:00:00Z`);
        if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) continue;
        year = rowYear;
        previousMonth = month;
        entries.push({
            sourceId: `feature:${new URL(featureUrl).pathname}:${date}:${venueKey(venue)}`,
            date, category: 'TOUR', title, venue, specialNote: note || null,
            performanceTitle: `${title}${note ? ` ${note}` : ''} ${start[1]}:${start[2]}開演`,
            detailUrl: featureUrl,
        });
    }
    const sourceCounts = new Map();
    for (const item of entries) sourceCounts.set(item.sourceId, (sourceCounts.get(item.sourceId) || 0) + 1);
    for (const item of entries) {
        if (sourceCounts.get(item.sourceId) > 1) {
            item.sourceId += `:${item.performanceTitle.match(/(\d{1,2}:\d{2})開演/)?.[1]}`;
        }
    }
    return entries;
}

// 会場欄に紛れ込みやすい別項目。ここまでを会場名として切り出す
const VENUE_STOP_WORDS = /(日程|開催日|開場|開演|出演|チケット|料金|問\s*合|主催)/;

/**
 * 詳細ページから会場名を取り出す
 * 取得できない場合は null（会場未定の告知もあるため、それ自体は異常ではない）
 */
function parseVenue(html) {
    // <head> の og:description に「会場：〜」が入っているページがあり、
    // そのまま探すと本文より先にヒットして誤った値を拾うため先に落とす
    const body = (html || '')
        .replace(/<head[\s\S]*?<\/head>/i, '')
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
        .replace(/<meta[^>]*>/gi, '');

    const patterns = [
        // <dt>会場</dt><dd>〜</dd>
        /<dt[^>]*>\s*(?:会場|開催地|場所)\s*<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/i,
        // <p>会場</p><p>〜</p> のように別要素に分かれている形
        /(?:会場|開催地|場所)\s*<\/[a-z]+>\s*<[^>]*>([\s\S]*?)</i,
        // 「会場：〜」と同一テキスト内に書かれている形
        /(?:会場|開催地|場所)\s*[：:]\s*([^<]+)/i,
    ];

    for (const re of patterns) {
        const m = body.match(re);
        if (!m) continue;

        let venue = stripTags(m[1]);
        // 「Zepp New Taipei 日程：2026/8/8」のように後続項目が続く場合は切る
        const stop = venue.search(VENUE_STOP_WORDS);
        if (stop > 0) venue = venue.slice(0, stop).trim();
        venue = venue.replace(/[：:]\s*$/, '').trim();

        // 日付だけを拾ってしまった場合は会場とみなさない
        if (!venue || /^\d{4}[./-]\d{1,2}/.test(venue)) continue;
        return venue;
    }
    return null;
}

/**
 * 「KT Zepp Yokohama 17:30/18:30」のように、一覧タイトルが
 * 会場名と開場・開演時刻で構成される場合の会場名を取り出す。
 */
function parseVenueFromTitle(title) {
    const value = stripTags(title);
    const timeIndex = value.search(/\s+(?:day\s+|night\s+|open\s+)?\d{1,2}[:：]\d{2}/i);
    if (timeIndex < 0) return null;

    const venue = value.slice(0, timeIndex).replace(/[~〜～][^~〜～]{1,20}生誕祭[~〜～]/g, '').trim();
    return venue.length >= 3 ? venue : null;
}

function parseBirthdayNote(title) {
    return stripTags(title).match(/[~〜～][^~〜～]{1,20}生誕祭[~〜～]/)?.[0] || null;
}

/**
 * 一覧タイトルの開場/開演表記から開演日時と収集開始日時を作る。
 * 通常の「開場/開演」は2番目、昼夜2公演は最後の時刻を採用する。
 */
function detectTimezone(venue, title = '') {
    const location = `${venue || ''} ${title}`;
    if (/taipei|台北|台湾/i.test(location)) return 'Asia/Taipei';
    if (/韓国|仁川|korea|incheon/i.test(location)) return 'Asia/Seoul';
    return 'Asia/Tokyo';
}

function parsePerformanceTimes(date, title, venue) {
    const value = stripTags(title);
    const timezone = detectTimezone(venue, value);
    const explicitStart = value.match(/(\d{1,2})[:：](\d{2})\s*開演/);
    const times = [...value.matchAll(/(\d{1,2})[:：](\d{2})/g)];
    const start = explicitStart || times.at(-1);
    if (!start) return { starts_at: null, collect_after: null, timezone };

    const hour = Number(start[1]);
    const minute = Number(start[2]);
    if (hour > 23 || minute > 59) return { starts_at: null, collect_after: null, timezone };

    const startsAt = dayjs.tz(
        `${date} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        timezone
    );
    if (!startsAt.isValid()) return { starts_at: null, collect_after: null, timezone };

    return {
        starts_at: startsAt.toISOString(),
        collect_after: startsAt.add(3, 'hour').toISOString(),
        timezone,
    };
}

/**
 * 公演種別を推定する
 * 一覧の EVENT はフェス等の複数アーティスト公演、TOUR は自身のツアー
 */
function detectType(category, venue) {
    if (category === 'EVENT') return 'FESTIVAL';
    if (category === 'NEWS_FESTIVAL') return 'FESTIVAL';
    if (category === 'NEWS') return 'EVENT';

    const v = (venue || '').toLowerCase();
    if (v.includes('ドーム') || v.includes('dome')) return 'ARENA';
    if (v.includes('アリーナ') || v.includes('arena') || v.includes('武道館') || v.includes('メッセ')) return 'ARENA';
    if (v.includes('zepp') || v.includes('ライブハウス')) return 'LIVEHOUSE';
    if (v.includes('ホール') || v.includes('hall') || v.includes('会館')) return 'HALL';
    return 'ONEMAN';
}

/**
 * ソース側IDで登録済みか判定する
 * 詳細ページを取得する前に判定できるため、既知の公演では追加リクエストを出さずに済む
 */
async function findLiveBySourceId(sourceId) {
    const result = await db.query(
        'SELECT id FROM lives WHERE external_source_id = $1',
        [`${SOURCE_NAME}:${sourceId}`]
    );
    return result.rows[0]?.id ?? null;
}

/**
 * 表記揺れを落とした比較用キー（大小文字・空白・記号を除去）
 */
function comparisonKey(value) {
    return (value || '')
        .toLowerCase()
        .replace(/[\s\u3000]/g, '')
        .replace(/[.．・､、,()（）「」【】\-‐－―ー~〜!！?？]/g, '');
}

/**
 * 会場名の比較キー。
 * 公式サイトは「香川・国営讃岐まんのう公園」、手動登録は「讃岐まんのう公園」のように
 * 都道府県や「国営」等の前置きが付いたり付かなかったりするため、
 * 完全一致では突き合わせられない。
 */
function venueKey(venue) {
    return comparisonKey(normalizeVenueName(venue))
        .replace(/^[^\u30fb]*?[都道府県]/, '')
        .replace(/^(国営|市営|県営)/, '');
}

/**
 * 2つの会場名が同じ会場を指しているとみなせるか。
 * 短い方が長い方に含まれていれば同一とみなす（前置きの有無を吸収する）。
 */
function isSameVenue(a, b) {
    const ka = venueKey(a);
    const kb = venueKey(b);
    if (!ka || !kb) return false;
    if (ka === kb) return true;

    // 「まんのう公園」のような短すぎる断片での誤判定を避ける
    const shorter = ka.length <= kb.length ? ka : kb;
    const longer = ka.length <= kb.length ? kb : ka;
    return shorter.length >= 4 && longer.includes(shorter);
}

/**
 * 手動登録済みの公演と重複しないよう、同日・同会場・同時刻
 * （会場不明なら同公演名・同時刻）の公演を探す。
 * 同名でも会場表記が一致しない場合や、時刻不明・複数候補は判断を保留する。
 *
 * 会場名もツアー名も表記が揺れるため、正規化したキーで突き合わせる。
 * 実際に「Monster BaSH 2026 / 讃岐まんのう公園」と
 * 「MONSTER baSH 2026 / 香川・国営讃岐まんのう公園」が二重登録された。
 */
async function findExistingLive(entry, venue, startsAt, listedSourceIds) {
    const sameDate = await db.query(
        'SELECT id, venue, tour_name, starts_at, external_source_id FROM lives WHERE date = $1',
        [entry.date]
    );

    const matches = [];
    let uncertain = false;
    for (const live of sameDate.rows) {
        const sameVenue = venue && isSameVenue(venue, live.venue);
        const sameTitle = comparisonKey(entry.title)
            && comparisonKey(entry.title) === comparisonKey(live.tour_name);
        if (!sameVenue && !sameTitle) continue;
        // 現在の一覧に別行として掲載されている場合だけ、別公演と確定できる。
        // 過去に取り込んだ特設表の会場表記が変わっただけなら旧source IDは一覧にない。
        const featurePath = entry.sourceId.match(/^feature:(\/feature\/[^:]+):/i)?.[1];
        const existingSourceId = live.external_source_id;
        const sameSourceGroup = featurePath
            ? existingSourceId?.startsWith(`${SOURCE_NAME}:feature:${featurePath}:`)
            : /^\d+$/.test(entry.sourceId) && existingSourceId?.startsWith(`${SOURCE_NAME}:`)
                && /^\d+$/.test(existingSourceId.slice(SOURCE_NAME.length + 1));
        const separatelyListed = sameSourceGroup && listedSourceIds.has(existingSourceId);
        // 同名の別会場か会場表記揺れかを断定できないため、自動で結び付けたり追加したりしない。
        if (sameTitle && venue && live.venue && !sameVenue) {
            if (!separatelyListed) uncertain = true;
            continue;
        }
        const existingStart = live.starts_at ? new Date(live.starts_at).toISOString() : null;
        if (!startsAt || !existingStart) uncertain = true;
        else if (startsAt === existingStart) matches.push(live.id);
        else if (!separatelyListed) uncertain = true;
    }
    if (matches.length === 1 && !uncertain) return { id: matches[0], ambiguous: false };
    return { id: null, ambiguous: uncertain || matches.length > 1 };
}

async function metadataTransaction(action) {
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const result = await action(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await rollback(client);
        throw err;
    } finally {
        client.release();
    }
}

async function linkOfficialSource(liveId, entry, performanceTimes, venue = null) {
    await metadataTransaction(async client => {
        // 属性の公演行ロックを先に取り、出典/時刻の関連付けも同じトランザクションで処理する。
        await saveMetadataCandidates(client, liveId, buildOfficialCandidates(entry, venue));
        await client.query(
            `UPDATE lives
             SET external_source_id = COALESCE(external_source_id, $1),
                 import_metadata = COALESCE(import_metadata, '{}'::jsonb) || $2::jsonb,
                 starts_at = COALESCE(starts_at, $3),
                 collect_after = COALESCE(collect_after, $4),
                 timezone = CASE WHEN timezone = 'Asia/Tokyo' AND $5 <> 'Asia/Tokyo' THEN $5 ELSE timezone END,
                 special_note = COALESCE(special_note, $7)
             WHERE id = $6`,
            [
                `${SOURCE_NAME}:${entry.sourceId}`,
                JSON.stringify({ source: SOURCE_NAME, source_url: entry.detailUrl, category: entry.category, linked_at: new Date().toISOString() }),
                performanceTimes.starts_at,
                performanceTimes.collect_after,
                performanceTimes.timezone,
                liveId,
                entry.specialNote || null,
            ]
        );
    });
}

/**
 * 公式サイトのスケジュールを取り込む
 *
 * @param {{dryRun?: boolean}} options dryRun 時は DB に書き込まない
 * @returns {{fetched: number, candidates: number, created: number, skipped: number, errors: number, created_lives: object[]}}
 */
async function importSchedule({ dryRun = false } = {}) {
    const stats = { fetched: 0, candidates: 0, created: 0, skipped: 0, errors: 0, created_lives: [] };
    let featureParseFailures = 0;

    let entries = [];
    try {
        let listUrl = LIST_URL;
        const visitedUrls = new Set();

        // 発表直後の公演は翌月以降の一覧に出るため、最大6か月先まで確認する。
        for (let month = 0; month < 6 && listUrl && !visitedUrls.has(listUrl); month++) {
            visitedUrls.add(listUrl);
            const html = await fetchHtml(listUrl);
            entries.push(...parseScheduleList(html));
            listUrl = parseNextMonthUrl(html);
        }

        // 同じ公演が月一覧の境界で重複して返っても1回だけ処理する。
        entries = [...new Map(entries.map((entry) => [entry.sourceId, entry])).values()];

        const newsHtml = await fetchHtml(NEWS_URL);
        for (const newsEntry of parseNewsList(newsHtml)) {
            try {
                await sleep(DETAIL_INTERVAL_MS);
                const detailHtml = await fetchHtml(newsEntry.detailUrl);
                const featureUrls = parseNewsFeatureUrls(detailHtml);
                let featureHasScheduleList = false;
                let featureFetchFailed = false;
                let featureMissingSchedule = false;
                for (const featureUrl of featureUrls) {
                    try {
                        await sleep(DETAIL_INTERVAL_MS);
                        const featureHtml = await fetchHtml(featureUrl);
                        const featureEntries = parseFeatureSchedule(newsEntry, featureUrl, featureHtml);
                        const scheduleList = featureHtml.match(/<ul[^>]*class="[^"]*scheduleList[^"]*"[^>]*>([\s\S]*?)<\/ul>/i)?.[1] || '';
                        featureHasScheduleList ||= Boolean(scheduleList);
                        const listedDates = (scheduleList.match(/<span[^>]*class="date"/gi) || []).length;
                        if (!scheduleList) featureMissingSchedule = true;
                        else if (!featureEntries.length || featureEntries.length < listedDates) {
                            featureParseFailures++;
                            await logToDb('warn', 'Schedule feature parsed incomplete entries', {
                                url: featureUrl, listedDates, parsed: featureEntries.length,
                            });
                            console.warn('[Schedule] 特設ページの公演抽出が不完全です');
                        }
                        entries.push(...featureEntries);
                    } catch (err) {
                        stats.errors++;
                        featureParseFailures++;
                        featureFetchFailed = true;
                        console.warn(`[Schedule] 特設ページ取得に失敗: ${err.message}`);
                    }
                }
                let parsedNews = null;
                if (!newsEntry.ticketNotice && (!featureUrls.length || (!featureHasScheduleList && !featureFetchFailed))) {
                    parsedNews = parseNewsDetail(newsEntry, detailHtml);
                    if (parsedNews) entries.push(parsedNews);
                }
                if (featureMissingSchedule && !parsedNews && !featureHasScheduleList) {
                    featureParseFailures++;
                    await logToDb('warn', 'Schedule feature parsed incomplete entries', {
                        url: featureUrls[0], listedDates: 0, parsed: 0,
                    });
                    console.warn('[Schedule] 特設ページの公演抽出が不完全です');
                }
            } catch (err) {
                stats.errors++;
                console.warn(`[Schedule] ニュース詳細取得に失敗: ${newsEntry.detailUrl} (${err.message})`);
            }
        }

        entries = [...new Map(entries.map((entry) => [entry.sourceId, entry])).values()];
    } catch (err) {
        stats.errors++;
        await logToDb('error', 'Schedule import failed', { error: err.message });
        throw err;
    }

    stats.fetched = entries.length;
    const listedSourceIds = new Set(entries.map(entry => `${SOURCE_NAME}:${entry.sourceId}`));
    console.log(`[Schedule] ${entries.length} 件のライブ関連エントリを取得`);

    if (featureParseFailures && entries.length) {
        await notifyAdmins({
            title: '公演情報の取り込みを確認してください',
            body: '公式特設ページから一部の公演を抽出できませんでした。',
            url: '/admin',
            type: 'schedule_import_broken',
        });
    }

    // スクレイピングのため、先方のHTML構造が変わるとパースが黙って0件になる。
    // ページは取得できているのに1件も取れない状態は異常として記録する
    if (entries.length === 0) {
        await logToDb('warn', 'Schedule import parsed no entries', {
            url: LIST_URL,
            hint: '一覧ページのHTML構造が変わった可能性があります',
        });
        console.warn('[Schedule] エントリを1件も抽出できませんでした。HTML構造の変更を確認してください');
        await notifyAdmins({
            title: '公演情報の取り込みに失敗',
            body: '公式サイトから公演を1件も抽出できませんでした。ページ構造が変わった可能性があります。',
            url: '/admin',
            type: 'schedule_import_broken',
        });
    }

    for (const entry of entries) {
        try {
            // 既知の公演は詳細ページを取りに行かない。
            // 定常状態では一覧の1リクエストだけで済み、相手サイトへの負荷を抑えられる
            const sourceLiveId = await findLiveBySourceId(entry.sourceId);
            if (sourceLiveId) {
                if (!dryRun) {
                    await linkOfficialSource(
                        sourceLiveId,
                        entry,
                        parsePerformanceTimes(entry.date, entry.performanceTitle || entry.title, entry.venue),
                        entry.venue
                    );
                }
                stats.skipped++;
                continue;
            }

            let venue = entry.venue || null;
            if (!venue && !entry.sourceId.startsWith('news:')) {
                try {
                    await sleep(DETAIL_INTERVAL_MS);
                    venue = parseVenue(await fetchHtml(entry.detailUrl));
                } catch (err) {
                    console.warn(`[Schedule] 詳細ページ取得に失敗: ${entry.detailUrl} (${err.message})`);
                }
            }
            venue ||= parseVenueFromTitle(entry.title);
            const performanceTimes = parsePerformanceTimes(entry.date, entry.performanceTitle || entry.title, venue);

            // 月別一覧のタイトルには、特設表で別欄の生誕祭注記が会場名に続いている。
            if (!entry.specialNote && !entry.sourceId.startsWith('news:') && !entry.sourceId.startsWith('feature:')) {
                entry.specialNote = parseBirthdayNote(entry.title);
            }

            const existing = await findExistingLive(entry, venue, performanceTimes.starts_at, listedSourceIds);
            if (existing.id) {
                if (!dryRun) await linkOfficialSource(existing.id, entry, performanceTimes, venue);
                stats.skipped++;
                continue;
            }
            if (existing.ambiguous) {
                stats.skipped++;
                await logToDb('warn', 'Schedule entry needs review', { sourceId: entry.sourceId, date: entry.date });
                continue;
            }
            stats.candidates++;

            const type = detectType(entry.category, venue);
            const live = {
                date: entry.date,
                venue: venue || '',
                tour_name: entry.title,
                type,
                external_source_id: `${SOURCE_NAME}:${entry.sourceId}`,
                ...performanceTimes,
            };

            if (dryRun) {
                stats.created_lives.push({ ...live, dryRun: true });
                continue;
            }

            // external_source_id にはユニーク制約を張っていない。
            // 本番では既に別用途（日付+会場+ツアー名のハッシュ）で使われており、
            // 同日同会場の昼夜2公演が同じ値を持つため、一意にできない。
            // 重複は上の findLiveBySourceId / findExistingLive で防ぐ。
            const inserted = await metadataTransaction(async client => {
                const result = await client.query(
                    `INSERT INTO lives (date, venue, tour_name, type, setlist_status, external_source_id, import_metadata, starts_at, collect_after, timezone, special_note)
                     VALUES ($1, $2, $3, $4, 'UNKNOWN_SETLIST', $5, $6, $7, $8, $9, $10)
                     RETURNING id`,
                    [
                        live.date, live.venue, live.tour_name, live.type, live.external_source_id,
                        JSON.stringify({ source: SOURCE_NAME, source_url: entry.detailUrl, category: entry.category, imported_at: new Date().toISOString() }),
                        live.starts_at, live.collect_after, live.timezone, entry.specialNote || null,
                    ]
                );
                await saveMetadataCandidates(client, result.rows[0].id, buildOfficialCandidates(entry, venue));
                return result;
            });

            stats.created++;
            stats.created_lives.push({ id: inserted.rows[0].id, ...live });
            console.log(`[Schedule] 新規公演を追加: ${live.date} ${live.tour_name} @ ${live.venue || '(会場未定)'}`);
        } catch (err) {
            stats.errors++;
            console.error('[Schedule] エントリ処理エラー:', err);
            await logToDb('error', 'Schedule entry failed', { error: err.message, sourceId: entry.sourceId });
        }
    }

    await logToDb(stats.errors > 0 ? 'warn' : 'info', 'Schedule import finished', {
        fetched: stats.fetched,
        candidates: stats.candidates,
        created: stats.created,
        skipped: stats.skipped,
        errors: stats.errors,
        dryRun,
    });

    // 新規公演があった時だけ通知する（出演解禁を知るのがこの機能の目的）
    if (!dryRun && stats.created > 0) {
        const lines = stats.created_lives
            .slice(0, 5)
            .map((l) => `${l.date.replace(/-/g, '/')} ${l.tour_name}`);
        if (stats.created_lives.length > 5) lines.push(`ほか${stats.created_lives.length - 5}件`);

        await notifyAdmins({
            title: `新しい公演を${stats.created}件追加しました`,
            body: lines.join('\n'),
            url: '/admin?tab=lives&review=unconfirmed',
            type: 'schedule_imported',
        });
    }

    return stats;
}

/**
 * 定期実行。出演発表は解禁タイミングが読めないため、低頻度で回す。
 */
function startScheduleImport(intervalMs = 12 * 60 * 60 * 1000) {
    const run = () => importSchedule().catch((err) => console.error('[Schedule] 取り込み失敗:', err.message));
    run();
    setInterval(run, intervalMs);
}

module.exports = {
    importSchedule,
    startScheduleImport,
    parseScheduleList,
    parseNextMonthUrl,
    parseNewsList,
    parseNewsDetail,
    parseNewsFeatureUrls,
    parseFeatureSchedule,
    parseVenue,
    parseVenueFromTitle,
    parsePerformanceTimes,
    detectTimezone,
    detectType,
    isSameVenue,
    venueKey,
    LIST_URL,
    NEWS_URL,
    SOURCE_NAME,
};

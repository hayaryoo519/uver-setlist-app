jest.mock('../../db');
jest.mock('../../utils/lineNotification', () => ({ notifyDraftAdded: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/xClient', () => {
    class XCollectorAbortError extends Error {}
    return { getPosts: jest.fn(), XCollectorAbortError };
});

const db = require('../../db');
const xClient = require('../../services/xClient');
const systemOne = require('../../services/typesafeSystemOne');
const collector = require('../../services/collector');
const xImageOcr = require('../../services/xImageOcr');
const { XCollectorAbortError } = xClient;

const SONGS = [
    { id: 1, title: 'CORE PRIDE', normalized_title: 'core pride' },
    { id: 2, title: 'IMPACT', normalized_title: 'impact' },
    { id: 3, title: '7th Trigger', normalized_title: '7th trigger' },
    { id: 4, title: '儚くも永久のカナシ', normalized_title: '儚くも永久のカナシ' },
    { id: 5, title: 'ODD FUTURE', normalized_title: 'odd future' },
];

function makePost(overrides = {}) {
    return {
        post_id: '1',
        post_url: 'https://x.com/i/status/1',
        posted_at: '2026-08-12T13:00:00Z',
        author: 'fan',
        text: '本日のセトリ',
        ...overrides,
    };
}

// 曲マスタ一致率の足切り(30%)を通す構成: 12曲中5曲がマスタに存在（42%）
const TWELVE_SONGS = [
    'CORE PRIDE', 'IMPACT', '7th Trigger', '儚くも永久のカナシ', 'ODD FUTURE',
    ...Array.from({ length: 7 }, (_, i) => `曲${i + 6}`),
];

// マスタに1曲も無いセトリ（他アーティストのセトリを模したもの）
const OTHER_ARTIST_SONGS = Array.from({ length: 12 }, (_, i) => `別アーティスト曲${i}`);

describe('collector', () => {
    const originalTypesafeKey = process.env.TYPESAFE_API_KEY;

    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.TYPESAFE_API_KEY;
        collector._resetCaches();
        jest.spyOn(collector, 'identifySetlist').mockResolvedValue({ is_setlist: false, songs: [] });
    });

    afterEach(() => {
        if (originalTypesafeKey) process.env.TYPESAFE_API_KEY = originalTypesafeKey;
        else delete process.env.TYPESAFE_API_KEY;
        jest.restoreAllMocks();
    });

    describe('収集ログの機密情報保護', () => {
        const marker = 'private-collector@example.invalid Bearer fixture-token';
        const privateLogs = () => db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO collector_logs'));

        it('取得失敗は件数を残し、検索語・例外詳細を保存しない', async () => {
            xClient.getPosts.mockRejectedValueOnce(new Error(marker));
            db.query.mockResolvedValue({ rows: [] });
            expect(await collector.collect(marker, 7)).toBe(0);
            const logs = privateLogs();
            expect(logs).toHaveLength(1);
            expect(JSON.stringify(logs)).not.toContain(marker);
            expect(JSON.parse(logs[0][1][2])).toMatchObject({ liveId: 7, errors: 1, fetched: 0 });
        });

        it('中断エラーを維持し、DBログへ例外詳細を保存しない', async () => {
            xClient.getPosts.mockRejectedValueOnce(new XCollectorAbortError(marker));
            db.query.mockResolvedValue({ rows: [] });
            await expect(collector.collect(marker, 7)).rejects.toThrow(XCollectorAbortError);
            expect(JSON.stringify(privateLogs())).not.toContain(marker);
            expect(privateLogs()[0][1][0]).toBe('warn');
        });

        it('DBログ保存失敗でも詳細をコンソールに出さない', async () => {
            const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
            xClient.getPosts.mockRejectedValueOnce(new Error(marker));
            db.query.mockRejectedValueOnce(new Error(marker));
            expect(await collector.collect(marker, 7)).toBe(0);
            expect(spy).toHaveBeenCalledWith('Failed to write collector log to DB: details suppressed');
            expect(JSON.stringify(spy.mock.calls)).not.toContain(marker);
        });

        it('事前分類失敗の本文や例外詳細を保存せずGPTへ継続する', async () => {
            process.env.TYPESAFE_API_KEY = 'fixture-key';
            jest.spyOn(systemOne, 'askChoice').mockRejectedValueOnce(new Error(marker));
            db.query.mockResolvedValue({ rows: [] });
            expect(await collector.preclassifySetlistPost(marker)).toMatchObject({ enabled: true, shouldSkip: false, error: 'details suppressed' });
            expect(JSON.stringify(privateLogs())).not.toContain(marker);
        });

        it('投稿URLと検索語を進捗・レート制限ログへ出さない', async () => {
            const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
            xClient.getPosts.mockResolvedValueOnce([makePost({ post_url: marker, text: marker, is_retweet: true })]);
            db.query.mockResolvedValue({ rows: [] });
            expect(await collector.collect(marker)).toBe(0);
            expect(await collector.collect(marker)).toBe(0);
            expect(JSON.stringify(spy.mock.calls)).not.toContain(marker);
            expect(JSON.stringify(privateLogs())).not.toContain(marker);
            expect(spy).toHaveBeenCalledWith('[Collector] Skipping retweet');
        });
    });

    describe('matchSong', () => {
        const songs = [
            { id: 1, title: 'CORE PRIDE', normalizedTitle: 'core pride', fuzzyKey: 'COREPRIDE' },
            { id: 3, title: '7th Trigger', normalizedTitle: '7th trigger', fuzzyKey: '7THTRIGGER' },
        ];

        it('完全一致で解決すること', () => {
            expect(collector.matchSong('CORE PRIDE', songs).id).toBe(1);
        });

        it('大文字小文字の違いを normalized_title で吸収すること', () => {
            expect(collector.matchSong('7TH TRIGGER', songs).id).toBe(3);
        });

        it('改名後に残った旧キーは fuzzy 照合へ迂回せず要確認にすること', () => {
            const stale = [{ id: 8, title: 'Renamed Fixture', normalizedTitle: 'old fixture', fuzzyKey: 'OLDFIXTURE' }];
            expect(collector.matchSong('Old Fixture', stale)).toBeNull();
            expect(collector.matchSong('Renamed Fixture', stale).id).toBe(8);
        });

        it('空白・記号の揺れをファジー一致で吸収すること', () => {
            expect(collector.matchSong('COREPRIDE', songs).id).toBe(1);
        });

        it('未知の曲は null を返すこと', () => {
            expect(collector.matchSong('存在しない曲', songs)).toBeNull();
        });

        it('空文字は null を返すこと', () => {
            expect(collector.matchSong('  ', songs)).toBeNull();
        });
    });

    describe('buildLiveContext', () => {
        it('日付・会場・公演名をプロンプト用の文面に含めること', () => {
            const ctx = collector.buildLiveContext({
                date: '2026-08-02', venue: 'みずほPayPay ドーム福岡', tour_name: 'NUMBER SHOT2026',
            });

            expect(ctx).toContain('2026-08-02');
            expect(ctx).toContain('みずほPayPay ドーム福岡');
            expect(ctx).toContain('NUMBER SHOT2026');
            expect(ctx).toContain('false');
        });

        it('Date 型の date も扱えること', () => {
            expect(collector.buildLiveContext({ date: new Date('2026-08-02T00:00:00Z'), venue: 'X' })).toContain('2026-08-02');
        });

        it('ライブ情報が無ければ空文字を返すこと', () => {
            expect(collector.buildLiveContext(null)).toBe('');
            expect(collector.buildLiveContext({})).toBe('');
        });
    });

    describe('getLive', () => {
        it('DATE型をタイムゾーン変換しない文字列として取得すること', async () => {
            xClient.getPosts.mockResolvedValueOnce([makePost()]);
            db.query.mockResolvedValue({ rows: [{ id: 9999, date: '2026-09-25', type: 'ONEMAN' }] });

            await collector.collect('UVERworld セトリ 日付確認', 9999);

            const liveQuery = db.query.mock.calls.find(([sql]) => sql.includes('FROM lives WHERE id = $1'));
            expect(liveQuery[0]).toContain('date::text AS date');
        });
    });

    describe('isPostBeforeLive', () => {
        it('対象公演の前日に投稿されたものを除外すること', () => {
            expect(collector.isPostBeforeLive('2026-09-24T11:53:01Z', {
                date: '2026-09-25', venue: 'KT Zepp Yokohama',
            })).toBe(true);
        });

        it('公演当日と翌日深夜の投稿は許可すること', () => {
            const live = { date: '2026-09-25', venue: 'KT Zepp Yokohama' };
            expect(collector.isPostBeforeLive('2026-09-25T11:00:00Z', live)).toBe(false);
            expect(collector.isPostBeforeLive('2026-09-25T16:00:00Z', live)).toBe(false);
        });

        it('台北公演は現地時刻で投稿日を判定すること', () => {
            expect(collector.isPostBeforeLive('2026-11-20T16:30:00Z', {
                date: '2026-11-21', venue: 'Zepp New Taipei', timezone: 'Asia/Taipei',
            })).toBe(false);
        });

        it('IANAタイムゾーンで夏時間を考慮すること', () => {
            const live = { date: '2026-07-01', venue: 'New York', timezone: 'America/New_York' };
            expect(collector.isPostBeforeLive('2026-07-01T03:30:00Z', live)).toBe(true);
            expect(collector.isPostBeforeLive('2026-07-01T04:30:00Z', live)).toBe(false);
        });
    });

    describe('getPostTimestamp', () => {
        it('posted_atがなければXの投稿IDから投稿日時を復元すること', () => {
            expect(collector.getPostTimestamp({ post_id: '2103090323815834029', posted_at: null }))
                .toBe('2026-09-24T11:53:01.383Z');
        });

        it('投稿日時も有効な投稿IDもなければnullを返すこと', () => {
            expect(collector.getPostTimestamp({ post_id: 'invalid', posted_at: null })).toBeNull();
        });
    });

    describe('preclassifySetlistPost', () => {
        it('TypeSafe APIキー未設定時は無効として従来処理へ流すこと', async () => {
            await expect(collector.preclassifySetlistPost('本日のセトリ')).resolves.toEqual({
                enabled: false,
                shouldSkip: false,
            });
        });

        it('高確信の非セトリ分類はスキップ対象にすること', async () => {
            process.env.TYPESAFE_API_KEY = 'test-key';
            jest.spyOn(systemOne, 'askChoice').mockResolvedValue({
                enabled: true,
                choice: 'prediction_or_wishlist',
                confidence: 0.93,
                probabilities: { prediction_or_wishlist: 0.93 },
            });

            const result = await collector.preclassifySetlistPost('セトリ予想 CORE PRIDE 聴きたい');

            expect(result).toMatchObject({
                enabled: true,
                shouldSkip: true,
                category: 'prediction_or_wishlist',
                confidence: 0.93,
            });
        });

        it('不確実な分類はGPT判定へフォールバックさせること', async () => {
            process.env.TYPESAFE_API_KEY = 'test-key';
            jest.spyOn(systemOne, 'askChoice').mockResolvedValue({
                enabled: true,
                choice: 'impression_only',
                confidence: 0.5,
                probabilities: { impression_only: 0.5 },
            });

            const result = await collector.preclassifySetlistPost('最高だった');

            expect(result.shouldSkip).toBe(false);
        });

        it('TypeSafe APIエラー時はログを残してGPT判定へフォールバックさせること', async () => {
            process.env.TYPESAFE_API_KEY = 'test-key';
            jest.spyOn(systemOne, 'askChoice').mockRejectedValue(new Error('typesafe down'));

            const result = await collector.preclassifySetlistPost('本日のセトリ');

            expect(result).toMatchObject({
                enabled: true,
                shouldSkip: false,
                error: 'details suppressed',
            });
            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('INSERT INTO collector_logs'),
                expect.arrayContaining(['warn', 'System One preclassification failed'])
            );
        });
    });

    describe('minSongsForType', () => {
        it.each([['FESTIVAL', 5], ['EVENT', 5]])('%s は %i 曲', (type, expected) => {
            expect(collector.minSongsForType(type)).toBe(expected);
        });

        it.each([['ONEMAN'], ['ARENA'], ['HALL'], ['LIVEHOUSE'], [null], [undefined]])(
            '%s は 10 曲（不明も厳しい方に倒す）',
            (type) => {
                expect(collector.minSongsForType(type)).toBe(10);
            }
        );
    });

    describe('calculateConfidence', () => {
        const parsed = (matchedCount, total) =>
            Array.from({ length: total }, (_, i) => ({
                position: i + 1,
                title: `曲${i}`,
                song_id: i < matchedCount ? i + 1 : null,
            }));

        it('曲マスタ全一致・妥当な曲数・複数投稿で高スコアになること', () => {
            expect(collector.calculateConfidence(parsed(20, 20), 5, 'クリーンなテキスト')).toBeGreaterThanOrEqual(0.9);
        });

        it('曲マスタに全く一致しなければ低スコアになること', () => {
            expect(collector.calculateConfidence(parsed(0, 20), 1, 'テキスト')).toBeLessThan(0.5);
        });

        it('重複投稿数が多いほどスコアが上がること', () => {
            const single = collector.calculateConfidence(parsed(10, 20), 1, 'text');
            const many = collector.calculateConfidence(parsed(10, 20), 5, 'text');
            expect(many).toBeGreaterThan(single);
        });

        it('公式投稿は信頼度を加点すること', () => {
            const normal = collector.calculateConfidence(parsed(20, 20), 1, '#セトリ', 'LIVEHOUSE', false);
            const official = collector.calculateConfidence(parsed(20, 20), 1, '#セトリ', 'LIVEHOUSE', true);
            expect(official).toBe(0.9);
            expect(official).toBeGreaterThan(normal);
        });

        it('曲が0件なら0を返すこと', () => {
            expect(collector.calculateConfidence([], 1, '')).toBe(0);
        });

        it('フェスの6曲は曲数妥当性で満点、ワンマンの6曲は減点されること', () => {
            const fes = collector.calculateConfidence(parsed(6, 6), 1, 'text', 'FESTIVAL');
            const oneman = collector.calculateConfidence(parsed(6, 6), 1, 'text', 'ONEMAN');
            expect(fes).toBeGreaterThan(oneman);
        });

        it('0〜1に収まること', () => {
            const score = collector.calculateConfidence(parsed(30, 30), 10, '');
            expect(score).toBeGreaterThanOrEqual(0);
            expect(score).toBeLessThanOrEqual(1);
        });
    });

    describe('isOfficialSource', () => {
        it('UVERworld公式の固定ユーザーIDを公式扱いすること', () => {
            expect(collector.isOfficialSource({ author_id: '150742452', author: 'UVERworld_dR2' })).toBe(true);
        });

        it('同じハンドル名でもユーザーIDが異なれば公式扱いしないこと', () => {
            expect(collector.isOfficialSource({ author_id: '999', author: 'UVERworld_dR2' })).toBe(false);
        });
    });

    describe('buildParsedSongs', () => {
        it('keeps the OCR opening SE at position zero', async () => {
            db.query.mockResolvedValueOnce({ rows: SONGS });

            const parsed = await collector.buildParsedSongs(['0. SE', 'CORE PRIDE'], 'SE');

            expect(parsed).toEqual([
                { position: 0, title: 'SE', song_id: null, matched_title: null },
                { position: 1, title: 'CORE PRIDE', song_id: 1, matched_title: 'CORE PRIDE' },
            ]);
        });

        it('曲マスタに一致した曲は song_id を持ち、不明曲は null になること', async () => {
            db.query.mockResolvedValueOnce({ rows: SONGS });

            const parsed = await collector.buildParsedSongs(['CORE PRIDE', '未知の曲']);

            expect(parsed).toEqual([
                { position: 1, title: 'CORE PRIDE', song_id: 1, matched_title: 'CORE PRIDE' },
                { position: 2, title: '未知の曲', song_id: null, matched_title: null },
            ]);
        });

        it('曲マスタ取得に失敗しても position/title は保持すること', async () => {
            db.query.mockRejectedValueOnce(new Error('db down'));

            const parsed = await collector.buildParsedSongs(['CORE PRIDE']);

            expect(parsed).toEqual([{ position: 1, title: 'CORE PRIDE', song_id: null, matched_title: null }]);
        });
    });

    describe('collect', () => {
        it('投稿が0件なら何も作成しないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([]);
            db.query.mockResolvedValue({ rows: [] });

            await expect(collector.collect('q1', 1)).resolves.toBe(0);
        });

        it('セトリでない投稿はドラフト化しないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: false, songs: [] });
            db.query.mockResolvedValue({ rows: [] });

            await expect(collector.collect('q2', 1)).resolves.toBe(0);
            expect(db.query).not.toHaveBeenCalledWith(
                expect.stringContaining('INSERT INTO raw_setlists'),
                expect.anything()
            );
        });

        it('System Oneが高確信で非セトリと判定した投稿はGPT判定前にスキップすること', async () => {
            process.env.TYPESAFE_API_KEY = 'test-key';
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            jest.spyOn(systemOne, 'askChoice').mockResolvedValue({
                enabled: true,
                choice: 'prediction_or_wishlist',
                confidence: 0.91,
                probabilities: { prediction_or_wishlist: 0.91 },
            });
            db.query.mockResolvedValue({ rows: [] });

            await expect(collector.collect('system-one-skip', 1)).resolves.toBe(0);

            expect(collector.identifySetlist).not.toHaveBeenCalled();
        });

        it('リツイートは処理せずスキップすること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost({ is_retweet: true })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });
            db.query.mockResolvedValue({ rows: [] });

            await expect(collector.collect('rt', 1)).resolves.toBe(0);
            expect(collector.identifySetlist).not.toHaveBeenCalled();
        });

        it('前日の投稿を連日公演の翌日側へ結び付けないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([
                makePost({ posted_at: '2026-09-24T11:53:01Z' }),
            ]);
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) {
                    return Promise.resolve({ rows: [{ id: 1717, date: '2026-09-25', venue: 'KT Zepp Yokohama', type: 'LIVEHOUSE' }] });
                }
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('UVERworld セトリ KT Zepp Yokohama', 1717)).resolves.toBe(0);

            expect(collector.identifySetlist).not.toHaveBeenCalled();
            expect(db.query).not.toHaveBeenCalledWith(
                expect.stringContaining('INSERT INTO raw_setlists'),
                expect.anything()
            );
        });

        it('posted_atがなくても投稿IDから前日投稿を判定すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([
                makePost({ post_id: '2103090323815834029', posted_at: null }),
            ]);
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) {
                    return Promise.resolve({ rows: [{ id: 1717, date: '2026-09-25', venue: 'KT Zepp Yokohama', type: 'LIVEHOUSE' }] });
                }
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('UVERworld セトリ KT Zepp Yokohama', 1717)).resolves.toBe(0);
            expect(collector.identifySetlist).not.toHaveBeenCalled();
        });

        it('ワンマンで曲数が10未満の投稿は候補にしないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: ['CORE PRIDE', 'IMPACT'] });
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [{ type: 'ONEMAN' }] });
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('q3', 1)).resolves.toBe(0);
        });

        // フェスは持ち時間が短く、本番実績でも最小6曲
        it('フェスなら6曲でもドラフト化すること', async () => {
            const SIX = ['CORE PRIDE', 'IMPACT', '曲3', '曲4', '曲5', '曲6'];
            collector.getPosts = jest.fn().mockResolvedValue([makePost({ post_id: '61', post_url: 'https://x.com/a/status/61' })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: SIX });
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [{ type: 'FESTIVAL' }] });
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('SELECT id, duplicate_count')) return Promise.resolve({ rows: [] });
                if (sql.includes('INSERT INTO raw_setlists')) return Promise.resolve({ rows: [{ id: 20 }] });
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('fes', 1)).resolves.toBe(1);
        });

        it('フェスでも5曲未満なら候補にしないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: ['CORE PRIDE', 'IMPACT', '曲3'] });
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [{ type: 'FESTIVAL' }] });
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('fes-short', 1)).resolves.toBe(0);
        });

        it('公演種別が不明なら厳しい方(10曲)を適用すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: Array.from({ length: 6 }, (_, i) => `曲${i}`) });
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [{ type: null }] });
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('unknown-type', 1)).resolves.toBe(0);
        });

        // フェスでは同じ会場の別アーティストのセトリが同一クエリで大量に引っかかる
        it('曲マスタ一致率が低いセトリは他アーティストとみなして捨てること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: OTHER_ARTIST_SONGS });
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [{ id: 1, type: 'FESTIVAL' }] });
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('other-artist', 1)).resolves.toBe(0);
            expect(db.query).not.toHaveBeenCalledWith(
                expect.stringContaining('INSERT INTO raw_setlists'),
                expect.anything()
            );
        });

        it('対象公演の情報を GPT 判定へ渡すこと', async () => {
            const live = { id: 1, date: '2026-08-02', venue: 'みずほPayPay ドーム福岡', tour_name: 'NUMBER SHOT2026', type: 'FESTIVAL' };
            collector.getPosts = jest.fn().mockResolvedValue([makePost()]);
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [live] });
                return Promise.resolve({ rows: [] });
            });

            await collector.collect('ctx', 1);

            expect(collector.identifySetlist).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({ venue: 'みずほPayPay ドーム福岡' })
            );
        });

        it('新規セトリを source_urls / source_post_ids 付きで登録すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost({ post_id: '999', post_url: 'https://x.com/i/status/999' })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });

            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('SELECT id, duplicate_count')) return Promise.resolve({ rows: [] });
                if (sql.includes('INSERT INTO raw_setlists')) return Promise.resolve({ rows: [{ id: 10 }] });
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('q4', 1)).resolves.toBe(1);

            const insertCall = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO raw_setlists'));
            expect(insertCall[1]).toEqual(
                expect.arrayContaining([1, ['https://x.com/i/status/999'], ['999']])
            );
        });

        it('公式アカウントの投稿は公式フラグと加点を付けて登録すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost({
                post_id: '1000', post_url: 'https://x.com/UVERworld_dR2/status/1000', author_id: '150742452',
            })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });

            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('SELECT id, duplicate_count')) return Promise.resolve({ rows: [] });
                if (sql.includes('INSERT INTO raw_setlists')) return Promise.resolve({ rows: [{ id: 11 }] });
                return Promise.resolve({ rows: [] });
            });

            await collector.collect('official', 1);

            const insertCall = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO raw_setlists'));
            expect(insertCall[0]).toContain('official_setlist');
            expect(insertCall[1].at(-1)).toBe(true);
            expect(insertCall[1].at(-2)).toBeGreaterThanOrEqual(0.7);
        });

        it('同一内容の別投稿は duplicate_count を増やし URL を追記すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost({ post_id: '2', post_url: 'https://x.com/i/status/2' })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });

            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('SELECT id, duplicate_count')) {
                    return Promise.resolve({
                        rows: [{ id: 10, duplicate_count: 1, source_urls: ['https://x.com/i/status/1'], source_post_ids: ['1'] }],
                    });
                }
                return Promise.resolve({ rows: [] });
            });

            await expect(collector.collect('q5', 1)).resolves.toBe(0);

            const selectCall = db.query.mock.calls.find(([sql]) => sql.includes('SELECT id, duplicate_count'));
            expect(selectCall[0]).toContain('live_id = $2');
            expect(selectCall[1][1]).toBe(1);
            const updateCall = db.query.mock.calls.find(([sql]) => sql.includes('UPDATE raw_setlists'));
            expect(updateCall[1][0]).toBe(2); // duplicate_count
            expect(updateCall[1]).toEqual(expect.arrayContaining(['https://x.com/i/status/2', '2']));
        });

        it('既にカウント済みの投稿IDなら duplicate_count を増やさないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost({ post_id: '1' })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });

            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('SELECT id, duplicate_count')) {
                    return Promise.resolve({
                        rows: [{ id: 10, duplicate_count: 3, source_urls: [], source_post_ids: ['1'] }],
                    });
                }
                return Promise.resolve({ rows: [] });
            });

            await collector.collect('q6', 1);

            expect(db.query).not.toHaveBeenCalledWith(
                expect.stringContaining('UPDATE raw_setlists'),
                expect.anything()
            );
        });

        it('登録済みの同一投稿でも公式ソースなら公式フラグへ昇格すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([makePost({
                post_id: '1', author_id: '150742452', author: 'UVERworld_dR2',
            })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });

            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('SELECT id, duplicate_count')) {
                    return Promise.resolve({ rows: [{
                        id: 10, duplicate_count: 1, source_urls: [], source_post_ids: ['1'], official_setlist: false,
                    }] });
                }
                return Promise.resolve({ rows: [] });
            });

            await collector.collect('official-upgrade', 1);

            const updateCall = db.query.mock.calls.find(([sql]) => sql.includes('SET official_setlist = true'));
            expect(updateCall).toBeDefined();
            expect(updateCall[1][0]).toBeGreaterThanOrEqual(0.7);
            expect(updateCall[1][1]).toBe(10);
        });

        it('同一ライブ×同一クエリはレート制限でスキップすること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([]);
            db.query.mockResolvedValue({ rows: [] });

            await collector.collect('same-query', 42);
            collector.getPosts.mockClear();
            await collector.collect('same-query', 42);

            expect(collector.getPosts).not.toHaveBeenCalled();
        });

        // 監視は1時間おきに起床する。レート制限を60分ちょうどにすると
        // 起床が数十秒早いだけで全スキップされ、実効間隔が2時間になっていた
        it('50分後の再実行はレート制限に掛からないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([]);
            db.query.mockResolvedValue({ rows: [] });
            const base = Date.now();
            jest.spyOn(Date, 'now').mockReturnValue(base);

            await collector.collect('hourly', 50);
            collector.getPosts.mockClear();

            Date.now.mockReturnValue(base + 50 * 60 * 1000);
            await collector.collect('hourly', 50);

            expect(collector.getPosts).toHaveBeenCalled();
        });

        it('レート制限でスキップした場合も記録を残すこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([]);
            db.query.mockResolvedValue({ rows: [] });

            await collector.collect('skip-log', 51);
            db.query.mockClear();
            await collector.collect('skip-log', 51);

            const logged = db.query.mock.calls.find(
                ([sql, params]) => sql.includes('collector_logs') && String(params[1]).includes('skipped')
            );
            expect(logged).toBeDefined();
        });

        it('同一ライブでもクエリが違えば実行すること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([]);
            db.query.mockResolvedValue({ rows: [] });

            await collector.collect('query-a', 43);
            await collector.collect('query-b', 43);

            expect(collector.getPosts).toHaveBeenCalledTimes(2);
        });

        it('レート制限エラーは呼び出し側へ再送出すること', async () => {
            collector.getPosts = jest.fn().mockRejectedValue(new XCollectorAbortError('429'));
            db.query.mockResolvedValue({ rows: [] });

            await expect(collector.collect('q7', 1)).rejects.toThrow(XCollectorAbortError);
        });

        it('通常の取得失敗は 0 件で終了すること', async () => {
            collector.getPosts = jest.fn().mockRejectedValue(new Error('boom'));
            db.query.mockResolvedValue({ rows: [] });

            await expect(collector.collect('q8', 1)).resolves.toBe(0);
        });
    });

    describe('公式投稿の画像からの下書き作成', () => {
        const OFFICIAL_ID = '150742452';
        const IMAGE_URL = 'https://pbs.twimg.com/media/FixtureOsakaSetlist.jpg';
        const OSAKA_LIVE = { id: 1, date: '2026-12-01', venue: '大阪城ホール', tour_name: 'FIXTURE TOUR', type: 'ONEMAN', timezone: 'Asia/Tokyo' };
        // 公式画像のfixture（Vision応答のモック）。曲順を崩さず12曲
        const IMAGE_SONGS = ['IMPACT', '曲A', 'CORE PRIDE', '曲B', '7th Trigger', '曲C', 'ODD FUTURE', '曲D', '儚くも永久のカナシ', '曲E', '曲F', '曲G'];

        function officialImagePost(overrides = {}) {
            return makePost({
                post_id: '5001',
                post_url: 'https://x.com/UVERworld_dR2/status/5001',
                posted_at: '2026-12-01T13:30:00Z',
                author: 'UVERworld_dR2',
                author_id: OFFICIAL_ID,
                text: '大阪公演ありがとうございました！本日のプレイリストはこちら',
                image_urls: [IMAGE_URL],
                ...overrides,
            });
        }

        function mockDb({ alreadyDrafted = false, existingHashDraft = null } = {}) {
            db.query.mockImplementation((sql) => {
                if (sql.includes('FROM songs')) return Promise.resolve({ rows: SONGS });
                if (sql.includes('FROM lives')) return Promise.resolve({ rows: [OSAKA_LIVE] });
                if (sql.includes('ANY(COALESCE(source_post_ids')) {
                    return Promise.resolve({ rows: alreadyDrafted ? [{ id: 77 }] : [] });
                }
                if (sql.includes('SELECT id, duplicate_count')) {
                    return Promise.resolve({ rows: existingHashDraft ? [existingHashDraft] : [] });
                }
                if (sql.includes('INSERT INTO raw_setlists')) return Promise.resolve({ rows: [{ id: 20 }] });
                return Promise.resolve({ rows: [] });
            });
        }

        const insertCalls = () => db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO raw_setlists'));
        const collectorLogs = () => db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO collector_logs'));

        let extractSpy;
        beforeEach(() => {
            extractSpy = jest.spyOn(xImageOcr, 'extractSetlistFromImages')
                .mockResolvedValue({ status: 'ok', is_setlist: true, songs: IMAGE_SONGS, imageUrls: [IMAGE_URL] });
        });

        it('本文に曲順がない公式投稿は画像から曲順を保ったpending下書きを作ること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb();

            await expect(collector.collect('official-image', 1)).resolves.toBe(1);

            expect(extractSpy).toHaveBeenCalledWith([IMAGE_URL], expect.stringContaining('大阪城ホール'));
            const [sql, params] = insertCalls()[0];
            expect(sql).toContain("'pending'");
            expect(sql).toContain("'x'");
            expect(sql).toContain('raw_image_url');
            expect(params[0]).toBe(1);
            expect(params[1]).toContain('大阪公演ありがとうございました');
            expect(params[1]).toContain(IMAGE_SONGS.join('\n'));
            expect(params[2]).toBe(IMAGE_URL);
            const parsed = JSON.parse(params[3]);
            expect(parsed.map((song) => song.title)).toEqual(IMAGE_SONGS);
            expect(parsed.map((song) => song.position)).toEqual(IMAGE_SONGS.map((_, i) => i + 1));
            expect(parsed.find((song) => song.title === 'CORE PRIDE').song_id).toBe(1);
            expect(params).toEqual(expect.arrayContaining([['https://x.com/UVERworld_dR2/status/5001'], ['5001']]));
            expect(params.at(-1)).toBe(true); // official_setlist
        });

        it('本文が空で画像だけの公式投稿も読み取ること', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost({ text: '' })]);
            mockDb();

            await expect(collector.collect('official-image-only', 1)).resolves.toBe(1);

            expect(collector.identifySetlist).not.toHaveBeenCalled();
            expect(insertCalls()[0][1][1]).toBe(`[画像から読み取り]\n${IMAGE_SONGS.join('\n')}`);
        });

        it('System Oneが本文を感想のみと判定しても公式画像は読み取ること', async () => {
            process.env.TYPESAFE_API_KEY = 'test-key';
            jest.spyOn(systemOne, 'askChoice').mockResolvedValue({ choice: 'impression_only', confidence: 0.95 });
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb();

            await expect(collector.collect('official-image-system-one', 1)).resolves.toBe(1);

            expect(collector.identifySetlist).not.toHaveBeenCalled();
            expect(extractSpy).toHaveBeenCalledTimes(1);
        });

        it('非公式投稿の画像は外部OCRへ送らないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost({ author: 'UVERworld_dR2', author_id: '999' })]);
            mockDb();

            await expect(collector.collect('fan-image', 1)).resolves.toBe(0);

            expect(extractSpy).not.toHaveBeenCalled();
            expect(insertCalls()).toHaveLength(0);
        });

        it('本文から抽出できる公式投稿は従来どおり本文を使い画像を読まないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost({ text: '本日のセトリ' })]);
            collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: TWELVE_SONGS });
            mockDb();

            await expect(collector.collect('official-text', 1)).resolves.toBe(1);

            expect(extractSpy).not.toHaveBeenCalled();
            const params = insertCalls()[0][1];
            expect(params[1]).toBe('本日のセトリ');
            expect(params[2]).toBeNull();
            expect(JSON.parse(params[3]).map((song) => song.title)).toEqual(TWELVE_SONGS);
        });

        it('画像のない公式投稿は画像読み取りを行わないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost({ image_urls: [] })]);
            mockDb();

            await expect(collector.collect('official-no-image', 1)).resolves.toBe(0);

            expect(extractSpy).not.toHaveBeenCalled();
        });

        it('許可していないホストの画像しかない場合は読み取らないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost({ image_urls: ['https://example.com/media/a.jpg'] })]);
            mockDb();

            await expect(collector.collect('official-bad-host', 1)).resolves.toBe(0);

            expect(extractSpy).not.toHaveBeenCalled();
        });

        it('同じ投稿・画像から作成済みなら再取得してもOCRせず二重下書きを作らないこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb({ alreadyDrafted: true });

            await expect(collector.collect('official-image-again', 1)).resolves.toBe(0);

            expect(extractSpy).not.toHaveBeenCalled();
            expect(insertCalls()).toHaveLength(0);
            const dedupCall = db.query.mock.calls.find(([sql]) => sql.includes('ANY(COALESCE(source_post_ids'));
            expect(dedupCall[1]).toEqual(['5001', [IMAGE_URL]]);
        });

        it('画像の取得失敗は文字投稿の収集を止めず、URLを記録しないこと', async () => {
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            extractSpy.mockResolvedValue({ status: 'fetch_failed', reason: 'mime' });
            collector.getPosts = jest.fn().mockResolvedValue([
                officialImagePost(),
                makePost({ post_id: '5002', post_url: 'https://x.com/i/status/5002', posted_at: '2026-12-01T14:00:00Z', text: 'セトリ' }),
            ]);
            collector.identifySetlist.mockImplementation(async (text) => (
                text === 'セトリ' ? { is_setlist: true, songs: TWELVE_SONGS } : { is_setlist: false, songs: [] }
            ));
            mockDb();

            await expect(collector.collect('official-image-fail', 1)).resolves.toBe(1);

            expect(insertCalls()).toHaveLength(1);
            expect(insertCalls()[0][1]).toEqual(expect.arrayContaining([['5002']]));
            const logs = collectorLogs();
            const failure = logs.find(([, params]) => params[1] === 'X image OCR failed');
            expect(JSON.parse(failure[1][2])).toEqual({ liveId: 1, status: 'fetch_failed', reason: 'mime' });
            const finished = logs.find(([, params]) => params[1] === 'X collection finished');
            expect(finished[1][0]).toBe('warn');
            expect(JSON.parse(finished[1][2])).toMatchObject({ imageOcr: 1, imageErrors: 1, created: 1, errors: 0 });
            const everything = JSON.stringify([logs, logSpy.mock.calls, warnSpy.mock.calls]);
            expect(everything).not.toContain('FixtureOsakaSetlist');
        });

        it('OCR失敗は下書きを作らず、同じ監視周期の別クエリでは再試行しないこと', async () => {
            extractSpy.mockResolvedValue({ status: 'ocr_failed' });
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb();

            await expect(collector.collect('official-ocr-fail-1', 1)).resolves.toBe(0);
            await expect(collector.collect('official-ocr-fail-2', 1)).resolves.toBe(0);

            expect(extractSpy).toHaveBeenCalledTimes(1);
            expect(insertCalls()).toHaveLength(0);
        });

        it('OCR失敗後もレート制限の間隔が過ぎれば再試行すること', async () => {
            const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
            extractSpy.mockResolvedValueOnce({ status: 'ocr_failed' });
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb();

            await collector.collect('official-ocr-retry', 1);
            nowSpy.mockReturnValue(1_000_000 + 50 * 60 * 1000);
            await expect(collector.collect('official-ocr-retry', 1)).resolves.toBe(1);

            expect(extractSpy).toHaveBeenCalledTimes(2);
        });

        it('セトリでない画像は下書きにせず、短時間に読み直さないこと', async () => {
            extractSpy.mockResolvedValue({ status: 'ok', is_setlist: false, songs: [], imageUrls: [IMAGE_URL] });
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb();

            await expect(collector.collect('official-poster-1', 1)).resolves.toBe(0);
            await expect(collector.collect('official-poster-2', 1)).resolves.toBe(0);

            expect(extractSpy).toHaveBeenCalledTimes(1);
            expect(insertCalls()).toHaveLength(0);
        });

        it('画像から読み取った曲数が最低曲数に満たなければ下書きにしないこと', async () => {
            extractSpy.mockResolvedValue({ status: 'ok', is_setlist: true, songs: ['CORE PRIDE', 'IMPACT'], imageUrls: [IMAGE_URL] });
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb();

            await expect(collector.collect('official-short', 1)).resolves.toBe(0);

            expect(insertCalls()).toHaveLength(0);
        });

        it('同じ曲順の既存下書きへは公式画像として集約し画像URLを補うこと', async () => {
            collector.getPosts = jest.fn().mockResolvedValue([officialImagePost()]);
            mockDb({ existingHashDraft: { id: 30, duplicate_count: 1, source_post_ids: ['4000'], official_setlist: false } });

            await expect(collector.collect('official-image-group', 1)).resolves.toBe(0);

            expect(insertCalls()).toHaveLength(0);
            const updateCall = db.query.mock.calls.find(([sql]) => sql.includes('UPDATE raw_setlists') && sql.includes('duplicate_count = $1'));
            expect(updateCall[0]).toContain('raw_image_url = COALESCE(raw_image_url, $7)');
            expect(updateCall[1]).toEqual([2, expect.any(Number), true, 'https://x.com/UVERworld_dR2/status/5001', '5001', 30, IMAGE_URL]);
        });
    });
});

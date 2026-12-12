jest.mock('../../db');
jest.mock('../../services/xClient', () => ({ getPosts: jest.fn(), XCollectorAbortError: class XCollectorAbortError extends Error {} }));
jest.mock('../../utils/pushNotification', () => ({ notifyAdmins: jest.fn().mockResolvedValue({}) }));
jest.mock('../../utils/lineNotification', () => ({ notifyDraftsCollected: jest.fn().mockResolvedValue() }));

const db = require('../../db');
const collector = require('../../services/collector');
const monitor = require('../../services/live_monitor');
const { generateHash } = require('../../utils/setlistHash');

// Issue本文で確認できる会場・公演日・投稿時刻・8曲構成だけを使う。
// 曲名と本文の詳細は未確認のため、以下は合成データであり実投稿の転記ではない。
const titles = ['CORE PRIDE', 'IMPACT', '7th Trigger', 'ODD FUTURE', 'Fixture 5', 'Fixture 6', 'Fixture 7', 'Fixture 8'];
const live = { id: 1740, date: '2026-12-11', venue: '豊洲PIT', type: 'ONEMAN', timezone: 'Asia/Tokyo' };
const post = {
    post_id: '2131422237479858386',
    post_url: 'https://x.com/UVERworld_dR2/status/2131422237479858386',
    posted_at: '2026-12-11T16:13:00Z',
    author_id: '150742452',
    text: `UVERworld 豊洲PIT 2026/12/11 >>Setlist\n${titles.map((title, i) => `${i + 1}. ${title}`).join('\n')}`,
};

describe('Issue 279 synthetic official text path', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        collector._resetCaches();
        db.query.mockImplementation(async sql => {
            if (sql.includes('FROM lives WHERE id')) return { rows: [live] };
            if (sql.includes('FROM songs')) return { rows: titles.slice(0, 4).map((title, i) => ({ id: i + 1, title, normalized_title: title.toLowerCase() })) };
            return { rows: [] };
        });
        jest.spyOn(collector, 'getPosts').mockResolvedValue([post]);
        jest.spyOn(collector, 'identifySetlist').mockResolvedValue({ is_setlist: true, songs: titles });
    });
    afterEach(() => jest.restoreAllMocks());

    it('keeps a Setlist venue query within the five-query budget', () => {
        const queries = monitor.buildQueries({ ...live, tour_name: 'Fixture Tour', prefecture: '東京' });
        expect(queries).toContain('UVERworld Setlist 豊洲PIT');
        expect(queries).toContain('UVERworld セトリ 豊洲PIT');
        expect(queries).toContain('UVERworld セットリスト 豊洲PIT');
        expect(queries.length).toBeLessThanOrEqual(5);
    });

    it('saves the eight ordered songs as a pending official draft', async () => {
        expect(await collector.collect('UVERworld Setlist 豊洲PIT', live.id)).toBe(1);
        const [sql, params] = db.query.mock.calls.find(([statement]) => statement.includes('INSERT INTO raw_setlists'));
        expect(sql).toContain("'pending'");
        expect(params[0]).toBe(live.id);
        expect(JSON.parse(params[3]).map(song => song.title)).toEqual(titles);
        expect(params.at(-1)).toBe(true);
    });

    it('does not lower the eight-song threshold for a non-official account', async () => {
        collector.getPosts.mockResolvedValue([{ ...post, author_id: '999' }]);
        expect(await collector.collect('fan-english', live.id)).toBe(0);
        expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO raw_setlists'))).toBe(false);
    });

    it('does not attach a different show or another artist to the target live', async () => {
        collector.getPosts.mockResolvedValue([{ ...post, text: post.text.replace('豊洲PIT', '別会場') }]);
        collector.identifySetlist.mockResolvedValueOnce({ is_setlist: false, songs: [] });
        expect(await collector.collect('wrong-show', live.id)).toBe(0);
        collector.getPosts.mockResolvedValue([{ ...post, post_id: 'other', text: post.text.replace('UVERworld', '別アーティスト') }]);
        collector.identifySetlist.mockResolvedValueOnce({ is_setlist: true, songs: Array.from({ length: 8 }, (_, i) => `別曲${i}`) });
        expect(await collector.collect('other-artist', live.id)).toBe(0);
        expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO raw_setlists'))).toBe(false);
    });

    it('deduplicates the same post across query terms and a changed extraction', async () => {
        let saved = null;
        db.query.mockImplementation(async (sql, params) => {
            if (sql.includes('FROM lives WHERE id')) return { rows: [live] };
            if (sql.includes('FROM songs')) return { rows: titles.slice(0, 4).map((title, i) => ({ id: i + 1, title, normalized_title: title.toLowerCase() })) };
            if (sql.includes('SELECT raw_text_hash FROM raw_setlists')) return { rows: saved ? [{ raw_text_hash: saved.hash }] : [] };
            if (sql.includes('SELECT id, duplicate_count')) return { rows: saved ? [{ id: 5, duplicate_count: 1, source_post_ids: [post.post_id], official_setlist: true }] : [] };
            if (sql.includes('INSERT INTO raw_setlists')) {
                saved = { hash: generateHash(titles.join('\n')) };
                return { rows: [{ id: 5 }] };
            }
            return { rows: [] };
        });
        expect(await collector.collect('UVERworld Setlist 豊洲PIT', live.id)).toBe(1);
        expect(await collector.collect('UVERworld セトリ 豊洲PIT', live.id)).toBe(0);
        collector.identifySetlist.mockResolvedValue({ is_setlist: true, songs: [...titles.slice(0, 7), 'Fixture altered'] });
        expect(await collector.collect('UVERworld セットリスト 豊洲PIT', live.id)).toBe(0);
        expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO raw_setlists'))).toHaveLength(1);
    });

    it('waits until the next configured morning run after a 01:13 post', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-12-11T16:19:00Z'));
        await monitor.monitor();
        expect(db.query).not.toHaveBeenCalled();
        jest.setSystemTime(new Date('2026-12-11T22:00:00Z'));
        db.query.mockImplementation(async sql => sql.includes('FROM lives l') ? { rows: [live] } : { rows: [] });
        const run = jest.spyOn(collector, 'collect').mockResolvedValue(0);
        await monitor.monitor();
        expect(run).toHaveBeenCalledWith('UVERworld Setlist 豊洲PIT', live.id, '2026-12-11T22:00:00.000Z');
        jest.useRealTimers();
    });
});

const request = require('supertest');
const express = require('express');
jest.mock('../../db', () => ({ pool: { connect: jest.fn() }, query: jest.fn() }));
jest.mock('../../middleware/authorization', () => ({
    authorize: (req, res, next) => { req.user = { user_id: 1, role: 'admin' }; next(); },
    adminCheck: (req, res, next) => next(),
    getOptionalUserId: async () => null,
}));
const db = require('../../db');
const app = express();
app.use(express.json());
app.use('/lives', require('../../routes/lives'));
app.use('/drafts', require('../../routes/drafts'));

const LOCK = 'SELECT id FROM lives WHERE id = $1 FOR NO KEY UPDATE';
const DELETE = 'DELETE FROM setlists WHERE live_id = $1';
const INSERT = 'INSERT INTO setlists (live_id, song_id, position) VALUES ($1, $2, $3)';
const NORMAL = "UPDATE lives SET setlist_status = 'NORMAL' WHERE id = $1";
let client;
const statements = () => client.query.mock.calls.map(([sql]) => sql);

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    client = { query: jest.fn().mockResolvedValue({ rows: [{ id: 12 }] }), release: jest.fn() };
    db.pool.connect.mockResolvedValue(client);
});
afterEach(() => {
    // プール経由のクエリは別接続に渡りうるため、成否を問わず使わない。
    expect(db.query).not.toHaveBeenCalled();
    jest.restoreAllMocks();
});

describe('PUT /lives/:id/setlist のトランザクション', () => {
    it('BEGINからCOMMITまでを1つの接続で順に実行し、1回だけ返却する', async () => {
        const res = await request(app).put('/lives/12/setlist').send({ songs: [5, 7, 5] });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ message: 'Setlist updated' });
        expect(client.query.mock.calls).toEqual([
            ['BEGIN'], [LOCK, ['12']], [DELETE, ['12']],
            [INSERT, ['12', 5, 1]], [INSERT, ['12', 7, 2]], [INSERT, ['12', 5, 3]],
            [NORMAL, ['12']], ['COMMIT'],
        ]);
        expect(db.pool.connect).toHaveBeenCalledTimes(1);
        expect(client.release.mock.calls).toEqual([[undefined]]);
    });

    it.each([[{ songs: [] }], [{}]])('空のセトリ %j は削除だけを確定し、状態を変えない', async body => {
        expect((await request(app).put('/lives/12/setlist').send(body)).status).toBe(200);
        expect(statements()).toEqual(['BEGIN', LOCK, DELETE, 'COMMIT']);
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    it.each([['BEGIN'], [LOCK], [DELETE], [INSERT], [NORMAL], ['COMMIT']])('%s の失敗を同じ接続でROLLBACKして返却する', async failing => {
        client.query.mockImplementation(async sql => {
            if (sql === failing) throw new Error('fixture failure');
            return { rows: [] };
        });
        const res = await request(app).put('/lives/12/setlist').send({ songs: [5] });
        expect(res.status).toBe(500);
        expect(res.text).toBe('Server Error');
        expect(statements().slice(-2)).toEqual([failing, 'ROLLBACK']);
        expect(client.release.mock.calls).toEqual([[undefined]]);
    });

    it('ROLLBACKも失敗した接続はプールへ戻さず破棄する', async () => {
        const rollbackError = new Error('fixture rollback failure');
        client.query.mockImplementation(async sql => {
            if (sql === DELETE) throw new Error('fixture failure');
            if (sql === 'ROLLBACK') throw rollbackError;
            return { rows: [] };
        });
        expect((await request(app).put('/lives/12/setlist').send({ songs: [5] })).status).toBe(500);
        expect(client.release.mock.calls).toEqual([[rollbackError]]);
    });

    it('接続を取得できなければ500を返す', async () => {
        db.pool.connect.mockRejectedValue(new Error('fixture connect failure'));
        const res = await request(app).put('/lives/12/setlist').send({ songs: [5] });
        expect(res.status).toBe(500);
        expect(res.text).toBe('Server Error');
        expect(client.query).not.toHaveBeenCalled();
    });
});

describe('同じ公演のセトリを置き換える他の経路', () => {
    it.each([
        ['/lives/12/import-setlist', { songs: [] }, '12'],
        ['/drafts/3/commit', { liveId: 12, setlist: [{ songId: 5, position: 0 }] }, 12],
    ])('%s も削除の直前に公演をロックする', async (path, body, liveId) => {
        expect((await request(app).post(path).send(body)).status).toBe(200);
        const calls = client.query.mock.calls;
        const deleteAt = calls.findIndex(([sql]) => sql === DELETE);
        expect(calls[deleteAt - 1]).toEqual([LOCK, [liveId]]);
        expect(statements().at(-1)).toBe('COMMIT');
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    it('ドラフト確定は曲順0を維持する', async () => {
        await request(app).post('/drafts/3/commit').send({ liveId: 12, setlist: [{ songId: 5, position: 0 }] });
        expect(client.query).toHaveBeenCalledWith(INSERT, [12, 5, 0]);
    });
});

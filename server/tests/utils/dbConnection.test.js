// 実物のpg/pg-poolとdb.jsを、このテスト専用の最小PostgreSQL互換サーバーへ接続して確かめる。
const net = require('node:net');
const express = require('express');
const request = require('supertest');
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../utils/pushNotification', () => ({ notifyNewLive: jest.fn() }));
jest.mock('../../middleware/authorization', () => ({
    authorize: (req, res, next) => { req.user = { user_id: 1, role: 'admin' }; next(); },
    adminCheck: (req, res, next) => next(),
    getOptionalUserId: async () => null,
}));

const message = (type, body = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
};
const READY = message('Z', Buffer.from('I'));
const AUTH_OK = message('R', Buffer.alloc(4));
const complete = message('C', Buffer.from('OK\0'));
const errorResponse = (severity, code) => message('E', Buffer.from(`S${severity}\0V${severity}\0C${code}\0Mfixture\0\0`));
// pg_terminate_backendで切られたときと同じ、FATAL 57P01とソケットの終了
const terminate = socket => socket.end(errorResponse('FATAL', '57P01'));

let server;
let sockets;
let statements;
let onStatement; // (sql, socket) => trueなら通常の応答をしない
let db;
let app;
let exit;

function handleConnection(socket) {
    const id = sockets.push(socket);
    let buffer = Buffer.alloc(0);
    let started = false;
    let failed = false;
    const run = sql => {
        statements.push([id, sql]);
        return onStatement(sql, socket);
    };
    socket.on('error', () => {});
    socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
            const offset = started ? 1 : 0;
            if (buffer.length < offset + 4) return;
            const length = buffer.readInt32BE(offset) + offset;
            if (buffer.length < length) return;
            const type = started ? String.fromCharCode(buffer[0]) : 'startup';
            const body = buffer.subarray(offset + 4, length);
            buffer = buffer.subarray(length);
            if (type === 'startup') { started = true; socket.write(Buffer.concat([AUTH_OK, READY])); }
            if (type === 'Q' && !run(body.toString('utf8', 0, body.length - 1))) socket.write(Buffer.concat([complete, READY]));
            if (type === 'P') failed = Boolean(run(body.toString('utf8').split('\0')[1]));
            if (type === 'E' && !failed) socket.write(complete);
            if (type === 'S' && !socket.writableEnded) socket.write(READY);
        }
    });
}

const until = async condition => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(condition()).toBe(true);
};

beforeEach(async () => {
    sockets = [];
    statements = [];
    onStatement = () => false;
    server = net.createServer(handleConnection);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    jest.replaceProperty(process, 'env', {
        ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(server.address().port),
        DB_USER: 'fixture', DB_NAME: 'fixture', DB_PASSWORD: 'fixture',
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
    jest.resetModules();
    db = require('../../db');
    app = express();
    app.use(express.json());
    app.use('/lives', require('../../routes/lives'));
    app.use('/songs', require('../../routes/songs'));
    app.use('/predictions', require('../../routes/predictions'));
});
afterEach(async () => {
    await db.pool.end();
    sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => server.close(resolve));
    expect(exit).not.toHaveBeenCalled();
    jest.restoreAllMocks();
});

const DELETE = 'DELETE FROM setlists WHERE live_id = $1';
const saveSetlist = () => request(app).put('/lives/12/setlist').send({ songs: [5, 7] });

describe('貸出中の接続の切断', () => {
    it.each([
        ['セトリ保存', DELETE, saveSetlist, res => expect(res.text).toBe('Server Error')],
        ['セトリ取り込み', DELETE, () => request(app).post('/lives/12/import-setlist').send({ songs: [] }),
            res => expect(res.body).toEqual({ message: 'Failed to import setlist' })],
        ['曲の復元', 'SELECT title FROM songs WHERE id = $1', () => request(app).patch('/songs/3/restore'),
            res => expect(res.body).toEqual({ message: 'Song restoration failed' })],
        ['予想作成', 'SELECT date::text as date FROM lives WHERE id = $1',
            () => request(app).post('/predictions').send({ live_id: 1, songs: [5] }),
            res => expect(res.text).toBe('Server Error')],
    ])('%sは既存の500を返して接続を破棄し、次の保存は新しい接続で成功する', async (name, cutAt, send, expectBody) => {
        const releases = [];
        db.pool.on('release', (err, client) => releases.push(client));
        onStatement = (sql, socket) => sql === cutAt && (terminate(socket), true);
        const res = await send();
        expect(res.status).toBe(500);
        expectBody(res);
        await until(() => db.pool.totalCount === 0);
        expect(releases).toHaveLength(1);

        onStatement = () => false;
        expect((await saveSetlist()).status).toBe(200);
        expect(statements.at(-1)).toEqual([2, 'COMMIT']);
        expect(db.pool.idleCount).toBe(1);
        expect(releases).toHaveLength(2);
    });

    it('クエリを実行していない間に切れても次のクエリが失敗し、返却時に破棄される', async () => {
        const client = await db.pool.connect();
        await client.query('BEGIN');
        const lost = new Promise(resolve => client.once('end', resolve));
        terminate(sockets[0]);
        await lost;
        await expect(client.query('SELECT 1')).rejects.toThrow();
        client.release();
        expect(db.pool.totalCount).toBe(0);
    });

    it('ROLLBACKだけが失敗した接続も使い回さない', async () => {
        const { rollback } = require('../../utils/dbConnection');
        onStatement = (sql, socket) => sql === 'ROLLBACK'
            && socket.write(Buffer.concat([errorResponse('ERROR', 'XX000'), READY]));
        const client = await db.pool.connect();
        await expect(rollback(client)).resolves.toBeUndefined();
        client.release();
        expect(db.pool.totalCount).toBe(0);
    });
});

it('待機中の接続が切れてもプロセスを終了せず、次のクエリは新しい接続で成功する', async () => {
    await db.query('SELECT 1');
    expect(db.pool.idleCount).toBe(1);
    terminate(sockets[0]);
    await until(() => db.pool.totalCount === 0);
    expect(console.error.mock.calls).toEqual([['[db] Connection lost']]);
    await db.query('SELECT 2');
    expect(statements).toEqual([[1, 'SELECT 1'], [2, 'SELECT 2']]);
});

it('貸し借りを繰り返してもリスナーが増えない', async () => {
    const counts = [];
    for (let i = 0; i < 5; i++) {
        const client = await db.pool.connect();
        counts.push(client.listenerCount('error'));
        client.release();
        await db.query('SELECT 1');
    }
    expect(counts).toEqual([1, 1, 1, 1, 1]);
    expect(sockets).toHaveLength(1);
});

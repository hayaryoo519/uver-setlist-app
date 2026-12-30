jest.mock('../../db', () => ({ pool: { connect: jest.fn() }, query: jest.fn() }));
jest.mock('../../middleware/authorization', () => ({
    authorize: (req, res, next) => { req.user = { user_id: 1, role: 'admin' }; next(); },
    adminCheck: (req, res, next) => next(),
    getOptionalUserId: async () => null
}));
jest.mock('../../utils/pushNotification', () => ({ notifyNewLive: jest.fn() }));
const express = require('express');
const request = require('supertest');
const db = require('../../db');

describe('PUT /lives/:id/setlist の曲順', () => {
    let app;
    let client;
    beforeEach(() => {
        jest.clearAllMocks();
        client = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
        db.pool.connect.mockResolvedValue(client);
        app = express();
        app.use(express.json());
        app.use('/lives', require('../../routes/lives'));
    });

    it.each([
        ['firstPositionが0なら0から', { firstPosition: 0 }, [0, 1]],
        ['firstPositionが1なら1から', { firstPosition: 1 }, [1, 2]],
        ['省略時は従来どおり1から', {}, [1, 2]],
        ['想定外の値は1から', { firstPosition: -5 }, [1, 2]]
    ])('%s保存する', async (_name, body, positions) => {
        const res = await request(app).put('/lives/7/setlist').send({ songs: [5, 1], ...body });
        expect(res.status).toBe(200);
        const inserted = client.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO setlists')).map(([, params]) => params);
        expect(inserted).toEqual([['7', 5, positions[0]], ['7', 1, positions[1]]]);
    });
});

jest.mock('../../db', () => ({ query: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const db = require('../../db');
const app = express();
app.use('/api/logs', require('../../routes/logs'));

describe('GET /api/logs/collector/lives/:liveId', () => {
    const secret = 'issue-279-fixture-secret';
    const previous = process.env.JWT_SECRET;
    let role, published, draftRows, logRows;
    const token = () => jwt.sign({ user_id: 9, session_version: 0 }, secret);

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.JWT_SECRET = secret;
        role = 'admin';
        published = false;
        draftRows = [];
        logRows = [];
        db.query.mockImplementation(async (sql) => {
            if (sql.includes('FROM users')) return { rows: [{ id: 9, role, session_version: 0 }] };
            if (sql.includes('FROM lives')) return { rows: [{ id: 1740 }] };
            if (sql.includes('FROM setlists')) return { rows: [{ exists: published }] };
            if (sql.includes('FROM raw_setlists')) return { rows: draftRows };
            if (sql.includes('FROM collector_logs')) return { rows: sql.includes("details->>'runId'") ? logRows : logRows.slice(0, 1) };
            throw new Error('unexpected query');
        });
    });
    afterAll(() => {
        if (previous === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previous;
    });

    it('rejects unauthenticated and non-admin callers before reading collection state', async () => {
        expect((await request(app).get('/api/logs/collector/lives/1740')).status).toBe(403);
        expect(db.query).not.toHaveBeenCalled();
        role = 'user';
        expect((await request(app).get('/api/logs/collector/lives/1740').set('token', token())).status).toBe(403);
        expect(db.query).toHaveBeenCalledTimes(1);
    });

    it.each(['0', '-1', '1x', '9007199254740992'])('rejects invalid live id %s', async id => {
        expect((await request(app).get(`/api/logs/collector/lives/${id}`).set('token', token())).status).toBe(400);
        expect(db.query).toHaveBeenCalledTimes(1);
    });

    it('reports missing logs as unknown even when a draft exists', async () => {
        draftRows = [
            { id: 1, status: 'pending', source: 'x', parsed_json: null, source_url: null, source_urls: null },
            { id: 2, status: 'pending', source: 'ocr', parsed_json: null, source_url: null, source_urls: null },
            { id: 3, status: 'approved', source: null, parsed_json: null, source_url: null, source_urls: null },
        ];
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            liveId: 1740, hasPublishedSetlist: false,
            drafts: { pending: 2, approved: 1, rejected: 0 },
            sources: [
                { id: 1, status: 'pending', source: 'x', songs: null, urls: [] },
                { id: 2, status: 'pending', source: 'ocr', songs: null, urls: [] },
                { id: 3, status: 'approved', source: null, songs: null, urls: [] },
            ],
            latestAttempt: { at: null, scope: 'unknown', result: 'unknown', summary: null },
        });
    });

    it('returns only saved source songs and links for the requested live', async () => {
        draftRows = [{ id: 5, status: 'pending', source: 'x',
            parsed_json: [{ position: 0, title: 'Intro' }, { position: 2, title: 'Second' }, { title: 'Unknown position' }],
            source_url: 'https://x.com/example/1',
            source_urls: ['https://x.com/example/1', 'https://x.com/example/2', 'javascript:alert(1)'] }];
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(200);
        expect(res.body.sources).toEqual([{ id: 5, status: 'pending', source: 'x',
            songs: [{ position: 0, title: 'Intro' }, { position: 2, title: 'Second' }, { position: null, title: 'Unknown position' }],
            urls: ['https://x.com/example/1', 'https://x.com/example/2'] }]);
        expect(db.query.mock.calls.find(([sql]) => sql.includes('FROM raw_setlists'))[1]).toEqual([1740]);
    });

    it('returns 404 for a missing live', async () => {
        db.query.mockImplementation(async sql => sql.includes('FROM users')
            ? { rows: [{ id: 9, role: 'admin', session_version: 0 }] }
            : { rows: [] });
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(404);
        expect(db.query).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['X post fetch failed', { fetched: 0, candidates: 0, created: 0, grouped: 0, errors: 1 }, 'fetch_failed'],
        ['X collection finished', { fetched: 0, candidates: 0, created: 0, grouped: 0, errors: 0 }, 'no_candidates'],
        ['X collection finished', { fetched: 1, candidates: 1, created: 1, grouped: 0, errors: 0 }, 'candidates_created'],
        ['X collection finished', { fetched: 1, candidates: 1, created: 0, grouped: 1, errors: 0 }, 'candidates_existing'],
    ])('returns safe outcome for %s / %s', async (message, details, expected) => {
        published = true;
        logRows = [{ created_at: '2026-12-12T07:00:00+09:00', message, details: { ...details, secret: 'private-marker' } }];
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(200);
        expect(res.body.hasPublishedSetlist).toBe(true);
        expect(res.body.latestAttempt.result).toBe(expected);
        expect(res.text).not.toContain('private-marker');
        const call = db.query.mock.calls.find(([sql]) => sql.includes('FROM collector_logs'));
        expect(call[1]).toEqual(['1740']);
    });

    it('aggregates one monitoring run so a later empty query does not hide an earlier draft', async () => {
        const runId = '2026-12-11T22:00:00.000Z';
        logRows = [
            { created_at: '2026-12-11T22:00:02Z', message: 'X collection finished', details: { runId, fetched: 0, candidates: 0, created: 0, grouped: 0, errors: 0 } },
            { created_at: '2026-12-11T22:00:01Z', message: 'X collection finished', details: { runId, fetched: 1, candidates: 1, created: 1, grouped: 0, errors: 0 } },
        ];
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(200);
        expect(res.body.latestAttempt).toMatchObject({ scope: 'run', result: 'candidates_created', summary: { fetched: 1, candidates: 1, created: 1 } });
        expect(db.query.mock.calls.find(([sql]) => sql.includes("details->>'runId'"))[1]).toEqual(['1740', runId]);
    });

    it('does not disclose database errors', async () => {
        db.query.mockRejectedValueOnce(new Error('private-marker'));
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(503); // authentication lookup failed
        expect(res.text).not.toContain('private-marker');
    });

    it('hides collection query errors behind a fixed response', async () => {
        const query = db.query.getMockImplementation();
        db.query.mockImplementation(async (sql, params) => {
            if (sql.includes('FROM raw_setlists')) throw new Error('private-marker');
            return query(sql, params);
        });
        const res = await request(app).get('/api/logs/collector/lives/1740').set('token', token());
        expect(res.status).toBe(500);
        expect(res.text).not.toContain('private-marker');
    });
});

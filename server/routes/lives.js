const router = require('express').Router();
const db = require('../db');
const { rollback } = require('../utils/dbConnection');
const { resolveSong, lockSongRegistration, identityStatus } = require('../utils/songIdentity');
const { lockLiveSetlist } = require('../utils/setlistLock');
const { authorize, adminCheck, getOptionalUserId } = require('../middleware/authorization');
const { normalizeVenueName } = require('../utils/songTranslations');
const { notifyNewLive } = require('../utils/pushNotification');
const { buildSetlistCandidates, saveMetadataCandidates } = require('../services/liveMetadataCandidates');
const { attachPublicLiveMetadata } = require('../services/publicLiveMetadata');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezonePlugin = require('dayjs/plugin/timezone');

dayjs.extend(utc);
dayjs.extend(timezonePlugin);

function parseOptionalTimestamp(value, fieldName, timezone = 'Asia/Tokyo') {
    if (value === undefined || value === null || value === '') return null;
    const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
    const parsed = hasOffset ? dayjs(value) : dayjs.tz(value, timezone);
    if (!parsed.isValid()) {
        const error = new Error(`${fieldName} must be a valid timestamp`);
        error.statusCode = 400;
        throw error;
    }
    return parsed.toISOString();
}

function validatePerformanceTimes(startsAt, collectAfter) {
    if (startsAt && collectAfter && new Date(collectAfter) < new Date(startsAt)) {
        const error = new Error('collect_after must be after starts_at');
        error.statusCode = 400;
        throw error;
    }
}

function parseTimezone(value) {
    const timezone = value || 'Asia/Tokyo';
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
        return timezone;
    } catch {
        const error = new Error('timezone must be a valid IANA time zone');
        error.statusCode = 400;
        throw error;
    }
}

// 属性候補/手動設定は既存の公演・セトリ更新から分離する。
router.use('/metadata-review', require('./liveMetadataReview'));
router.use('/:id/metadata', require('./liveMetadata'));

// GET All Lives with Advanced Filters
router.get('/', async (req, res) => {
    try {
        const {
            search,
            tour_name,
            startDate,
            endDate,
            prefecture,
            album,
            songIds,
            include_setlists
        } = req.query;

        let paramIndex = 1;
        let params = [];
        let whereClauses = [];
        let havingClause = '';

        // 1. Build Filter Conditions for CTE
        if (search) {
            whereClauses.push(`(l.title ILIKE $${paramIndex} OR l.venue ILIKE $${paramIndex} OR l.tour_name ILIKE $${paramIndex} OR l.special_note ILIKE $${paramIndex})`);
            params.push(`%${search}%`);
            paramIndex++;
        }

        // ツアー名による完全一致フィルタ
        if (tour_name) {
            whereClauses.push(`l.tour_name = $${paramIndex}`);
            params.push(tour_name);
            paramIndex++;
        }

        if (startDate) {
            whereClauses.push(`l.date >= $${paramIndex}`);
            params.push(startDate);
            paramIndex++;
        }

        if (endDate) {
            whereClauses.push(`l.date <= $${paramIndex}`);
            params.push(endDate);
            paramIndex++;
        }

        if (prefecture) {
            whereClauses.push(`l.prefecture = $${paramIndex}`);
            params.push(prefecture);
            paramIndex++;
        }

        if (album) {
            whereClauses.push(`s.album = $${paramIndex}`);
            params.push(album);
            paramIndex++;
        }

        let songIdList = [];
        if (songIds) {
            songIdList = songIds.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
            if (songIdList.length > 0) {
                whereClauses.push(`s.id = ANY($${paramIndex}::int[])`);
                params.push(songIdList);
                paramIndex++;

                // Ensure ALL selected songs are present (AND logic)
                havingClause = `HAVING COUNT(DISTINCT s.id) >= ${songIdList.length}`;
            }
        }

        const whereSql = whereClauses.length > 0 ? 'WHERE ' + whereClauses.join(' AND ') : '';

        // 2. Construct Query with CTE for filtering
        // We use DISTINCT l.id in the CTE to get the list of matching lives
        let query = `
            WITH filtered_lives AS (
                SELECT l.id
                FROM lives l
                LEFT JOIN setlists sl ON l.id = sl.live_id
                LEFT JOIN songs s ON sl.song_id = s.id
                ${whereSql}
                GROUP BY l.id
                ${havingClause}
            )
            SELECT l.id, l.tour_name, l.title, l.date::text as date, l.venue, l.type, l.prefecture, l.special_note, l.setlistfm_id, l.setlist_status, l.starts_at, l.collect_after, l.timezone
        `;

        if (include_setlists === 'true') {
            query += `,
                   COALESCE(
                       JSON_AGG(
                           JSON_BUILD_OBJECT('id', s_full.id, 'title', s_full.title, 'position', sl_full.position) 
                           ORDER BY sl_full.position
                       ) FILTER (WHERE s_full.id IS NOT NULL), 
                       '[]'
                   ) as setlist
            `;
        }

        query += `
            FROM lives l
            JOIN filtered_lives fl ON l.id = fl.id
        `;

        // If including setlists, we need to join again to get the full setlist details
        if (include_setlists === 'true') {
            query += `
                LEFT JOIN setlists sl_full ON l.id = sl_full.live_id
                LEFT JOIN songs s_full ON sl_full.song_id = s_full.id
                GROUP BY l.id
            `;
        }

        query += ` ORDER BY l.date DESC`;

        const result = await db.query(query, params);

        // Normalize venue names in response (translate romaji to Japanese)
        const normalizedRows = result.rows.map(row => ({
            ...row,
            venue: normalizeVenueName(row.venue)
        }));

        res.json(await attachPublicLiveMetadata(normalizedRows));
    } catch (err) {
        console.error('[lives] Listing failed');
        res.status(500).json({ message: "Server Error", error: 'Internal Server Error' });
    }
});

// GET Single Live with Setlist
router.get('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const currentUserId = await getOptionalUserId(req);
        const { isLiveClosed } = require('../utils/date');

        // 1. Get Live Details with prediction count (excluding soft deleted)
        const liveRes = await db.query(
            `SELECT id, tour_name, title, date::text as date, venue, type, prefecture, special_note, setlistfm_id, setlist_status, starts_at, collect_after, timezone,
                    (SELECT COUNT(*) FROM predictions p WHERE p.live_id = l.id AND p.deleted_at IS NULL) as prediction_count,
                    (SELECT id FROM predictions p WHERE p.live_id = l.id AND p.user_id = $2 AND p.deleted_at IS NULL LIMIT 1) as my_prediction_id
             FROM lives l WHERE id = $1`, 
            [id, currentUserId]
        );
        if (liveRes.rows.length === 0) return res.status(404).json("Live not found");
        
        const [live] = await attachPublicLiveMetadata(liveRes.rows);
        const is_closed = isLiveClosed(live.date);

        // 2. Get Setlist with Song Details
        const setlistRes = await db.query(
            `SELECT s.id as song_id, s.title, s.image_url, sl.position 
             FROM setlists sl
             JOIN songs s ON sl.song_id = s.id
             WHERE sl.live_id = $1
             ORDER BY sl.position ASC`,
            [id]
        );

        res.json({ 
            ...live, 
            venue: normalizeVenueName(live.venue), 
            setlist: setlistRes.rows,
            is_closed,
            has_predicted: !!live.my_prediction_id
        });
    } catch (err) {
        console.error('[lives] Detail fetch failed');
        res.status(500).json({ message: "Server Error" });
    }
});

// CREATE a Live (Admin only)
router.post('/', authorize, adminCheck, async (req, res) => {
    try {
        const { tour_name, title, date, venue: rawVenue, type = 'ONEMAN', special_note } = req.body;
        const timezone = parseTimezone(req.body.timezone);
        const startsAt = parseOptionalTimestamp(req.body.starts_at, 'starts_at', timezone);
        const collectAfter = parseOptionalTimestamp(req.body.collect_after, 'collect_after', timezone);
        validatePerformanceTimes(startsAt, collectAfter);

        // Normalize venue name (translate English to Japanese if applicable)
        const venue = normalizeVenueName(rawVenue);

        const values = [tour_name, title, date, venue, type, special_note, startsAt, collectAfter, timezone];
        const sql = "INSERT INTO lives (tour_name, title, date, venue, type, special_note, starts_at, collect_after, timezone) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *";
        let newLive;
        if (req.body.metadata_source !== undefined) {
            const source = req.body.metadata_source;
            if (!source || source.type !== 'setlistfm' || Object.keys(source).some(key => !['type', 'original'].includes(key))) {
                return res.status(400).json({ message: 'Invalid metadata_source' });
            }
            const candidates = buildSetlistCandidates(source.original);
            if (!source.original.id || !/^\d{2}-\d{2}-\d{4}$/.test(source.original.eventDate || '') ||
                source.original.eventDate.split('-').reverse().join('-') !== date) {
                return res.status(400).json({ message: 'Setlist source ID and matching event date are required' });
            }
            const client = await db.pool.connect();
            try {
                await client.query('BEGIN');
                newLive = await client.query(
                    `INSERT INTO lives (tour_name, title, date, venue, type, special_note, starts_at, collect_after, timezone, setlistfm_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
                    [...values, source.original.id],
                );
                await saveMetadataCandidates(client, newLive.rows[0].id, candidates, req.user.user_id);
                await client.query('COMMIT');
            } catch (err) {
                await rollback(client);
                if (err.code === '23505') { err.statusCode = 409; err.message = 'Live already imported'; }
                throw err;
            } finally {
                client.release();
            }
        } else {
            // 旧クライアントの通常追加は従来の契約を維持する。
            newLive = await db.query(sql, values);
        }


        const createdLive = newLive.rows[0];
        res.json(createdLive);

        // プッシュ通知を非同期で送信（レスポンスをブロックしない）
        notifyNewLive(createdLive).catch(err => {
            console.error('[lives] New live notification failed');
        });
    } catch (err) {
        console.error('[lives] Create failed');
        res.status(err.statusCode || 500).json({ message: err.statusCode >= 400 && err.statusCode < 500 ? err.message : "Server Error" });
    }
});

// UPDATE a Live (Admin only)
router.put('/:id', authorize, adminCheck, async (req, res) => {
    try {
        const { id } = req.params;
        const { tour_name, title, date, venue, type, special_note } = req.body;
        const hasStartsAt = Object.prototype.hasOwnProperty.call(req.body, 'starts_at');
        const hasCollectAfter = Object.prototype.hasOwnProperty.call(req.body, 'collect_after');
        const hasTimezone = Object.prototype.hasOwnProperty.call(req.body, 'timezone');
        const timezone = hasTimezone ? parseTimezone(req.body.timezone) : null;
        const startsAt = parseOptionalTimestamp(req.body.starts_at, 'starts_at', timezone || 'Asia/Tokyo');
        const collectAfter = parseOptionalTimestamp(req.body.collect_after, 'collect_after', timezone || 'Asia/Tokyo');
        validatePerformanceTimes(startsAt, collectAfter);

        console.log('[lives] Update started');

        const updateLive = await db.query(
            `UPDATE lives
             SET tour_name = $1, title = $2, date = $3, venue = $4, type = $5, special_note = $6,
                 starts_at = CASE WHEN $7 THEN $8 ELSE starts_at END,
                 collect_after = CASE WHEN $9 THEN $10 ELSE collect_after END,
                 timezone = CASE WHEN $11 THEN $12 ELSE timezone END
             WHERE id = $13 RETURNING *`,
            [tour_name, title, date, venue, type, special_note, hasStartsAt, startsAt, hasCollectAfter, collectAfter, hasTimezone, timezone, id]
        );

        if (updateLive.rows.length === 0) {
            console.warn('[lives] Update target not found');
            return res.status(404).json("Live not found");
        }

        console.log('[lives] Update completed');
        res.json(updateLive.rows[0]);
    } catch (err) {
        console.error('[lives] Update failed');
        res.status(err.statusCode || 500).json({ message: err.statusCode >= 400 && err.statusCode < 500 ? err.message : "Server Error" });
    }
});

// UPDATE Setlist for a Live (Admin only)
router.put('/:id/setlist', authorize, adminCheck, async (req, res) => {
    let client;
    let rollbackError;
    try {
        const { id } = req.params;
        const { songs } = req.body; // Expect array of song_ids
        // 冒頭SEを曲順0で保存する場合だけ0を受け取る。省略時は従来どおり1から始める。
        const firstPosition = req.body.firstPosition === 0 ? 0 : 1;

        // pool.queryは文ごとに別の接続を使いうるため、専用接続でトランザクションを完結させる
        client = await db.pool.connect();
        await client.query("BEGIN");
        await lockLiveSetlist(client, id);

        // 1. Delete existing setlist
        await client.query("DELETE FROM setlists WHERE live_id = $1", [id]);

        // 2. Insert new
        if (songs && songs.length > 0) {
            for (let i = 0; i < songs.length; i++) {
                const songId = songs[i];
                const position = i + firstPosition;
                await client.query(
                    "INSERT INTO setlists (live_id, song_id, position) VALUES ($1, $2, $3)",
                    [id, songId, position]
                );
            }
            // 曲が1曲以上登録されたらNORMALに自動更新
            await client.query(
                "UPDATE lives SET setlist_status = 'NORMAL' WHERE id = $1",
                [id]
            );
        }

        await client.query("COMMIT");
        res.json({ message: "Setlist updated" });
    } catch (err) {
        if (client) {
            try { await client.query("ROLLBACK"); } catch (error) { rollbackError = error; }
        }
        console.error('[lives] Setlist update failed');
        res.status(500).send("Server Error");
    } finally {
        // ROLLBACKできなかった接続は再利用せず破棄する
        if (client) client.release(rollbackError);
    }
});

// IMPORT Setlist from SetlistFM logic (Admin only)
router.post('/:id/import-setlist', authorize, adminCheck, async (req, res) => {
    let client;
    try {
        const { id } = req.params;
        const { songs } = req.body; // Expect array of { title, order } objects from SetlistFM

        if (!songs || !Array.isArray(songs)) {
            return res.status(400).json({ message: "Invalid songs data" });
        }

        client = await db.pool.connect();
        await client.query("BEGIN");
        await lockSongRegistration(client);
        await lockLiveSetlist(client, id);

        // 1. Delete existing setlist
        await client.query("DELETE FROM setlists WHERE live_id = $1", [id]);

        // 2. Process each song
        for (const song of songs) {
            const resolved = await resolveSong(client, song.title);
            const songId = resolved.song.id;

            // Insert into setlists
            await client.query(
                "INSERT INTO setlists (live_id, song_id, position) VALUES ($1, $2, $3)",
                [id, songId, song.order || 1] // Fallback order if missing, but usually provided
            );
        }

        // インポートしたらNORMALに自動更新
        await client.query(
            "UPDATE lives SET setlist_status = 'NORMAL' WHERE id = $1",
            [id]
        );

        await client.query("COMMIT");
        res.json({ message: "Setlist imported successfully", count: songs.length });

    } catch (err) {
        if (client) await rollback(client);
        console.error('[lives] Setlist import failed');
        res.status(identityStatus(err)).json({ message: "Failed to import setlist" });
    } finally {
        if (client) client.release();
    }
});

// BATCH DELETE Lives (Admin only)
router.post('/batch-delete', authorize, adminCheck, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json("Invalid IDs provided");
        }

        const deleteQuery = "DELETE FROM lives WHERE id = ANY($1::int[])";
        const result = await db.query(deleteQuery, [ids]);

        res.json({ message: "Lives deleted", count: result.rowCount });
    } catch (err) {
        console.error('[lives] Batch delete failed');
        res.status(500).send("Server Error");
    }
});

// DELETE a Live (Admin only)
router.delete('/:id', authorize, adminCheck, async (req, res) => {
    try {
        const { id } = req.params;
        const deleteLive = await db.query("DELETE FROM lives WHERE id = $1", [id]);

        if (deleteLive.rowCount === 0) {
            return res.status(404).json("Live not found");
        }

        res.json("Live deleted");
    } catch (err) {
        console.error('[lives] Delete failed');
        res.status(500).send("Server Error");
    }
});

module.exports = router;

const express = require('express');
const router = express.Router();
const db = require('../db');
const { authorize, adminCheck } = require('../middleware/authorization');

// すべてのエンドポイントで管理者認証が必要
router.use(authorize);
router.use(adminCheck);

// 最新10件のログ取得（毎日チェック用）
router.get('/recent', async (req, res) => {
    try {
        const result = await db.query(`
            SELECT 
                id,
                timestamp,
                event_type,
                message,
                user_email,
                ip_address
            FROM security_logs
            ORDER BY timestamp DESC
            LIMIT 10
        `);

        res.json({ logs: result.rows });
    } catch (err) {
        console.error('[logs] Recent logs fetch failed');
        res.status(500).json({ message: 'ログの取得に失敗しました' });
    }
});

// SNS収集ログ取得 (最新10件)
router.get('/collector', async (req, res) => {
    try {
        // ダッシュボードで期間を遡れるよう件数を可変にする（既定10件・最大200件）
        const parsed = Number.parseInt(req.query.limit, 10);
        const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 200) : 10;

        const result = await db.query(`
            SELECT id, level, message, details, created_at
            FROM collector_logs
            ORDER BY created_at DESC
            LIMIT $1
        `, [limit]);
        res.json({ logs: result.rows });
    } catch (err) {
        console.error('[logs] Collector logs fetch failed');
        res.status(500).json({ message: '収集ログの取得に失敗しました' });
    }
});

// 公演単位の収集状態。記録のない試行を「未実行」と推定しない。
router.get('/collector/lives/:liveId', async (req, res) => {
    const { liveId } = req.params;
    if (!/^[1-9]\d*$/.test(liveId) || !Number.isSafeInteger(Number(liveId))) {
        return res.status(400).json({ message: '公演IDが不正です' });
    }

    try {
        const id = Number(liveId);
        const live = await db.query('SELECT id FROM lives WHERE id = $1', [id]);
        if (live.rows.length === 0) return res.status(404).json({ message: '公演が見つかりません' });

        const [published, drafts, attempt] = await Promise.all([
            db.query('SELECT EXISTS(SELECT 1 FROM setlists WHERE live_id = $1) AS exists', [id]),
            db.query(`SELECT id, status, source, parsed_json, source_url, source_urls
                      FROM raw_setlists WHERE live_id = $1 ORDER BY created_at DESC, id DESC`, [id]),
            db.query(`SELECT created_at, message, details FROM collector_logs
                      WHERE details->>'liveId' = $1
                        AND message IN ('X collection finished', 'X post fetch failed')
                      ORDER BY created_at DESC, id DESC LIMIT 1`, [liveId]),
        ]);

        const counts = { pending: 0, approved: 0, rejected: 0 };
        for (const row of drafts.rows) {
            if (Object.hasOwn(counts, row.status)) counts[row.status] += 1;
        }
        const latest = attempt.rows[0];
        const runId = latest?.details?.runId;
        // 新しいログは監視起床回でまとめる。旧ログには識別子がないため
        // 直近クエリだけを返し、スコープを明示する。
        const entries = typeof runId === 'string' && runId
            ? (await db.query(`SELECT message, details FROM collector_logs
                               WHERE details->>'liveId' = $1 AND details->>'runId' = $2
                                 AND message IN ('X collection finished', 'X post fetch failed')`,
                              [liveId, runId])).rows
            : latest ? [latest] : [];
        const metric = key => entries.length > 0 && entries.every(row =>
            Number.isSafeInteger(row.details?.[key]) && row.details[key] >= 0)
            ? entries.reduce((sum, row) => sum + row.details[key], 0) : null;
        const summary = latest ? {
            fetched: metric('fetched'), candidates: metric('candidates'),
            created: metric('created'), grouped: metric('grouped'), errors: metric('errors'),
        } : null;
        let result = 'unknown';
        if (entries.length > 0) {
            if (summary.created > 0) result = 'candidates_created';
            else if (entries.some(row => row.message === 'X post fetch failed')) result = 'fetch_failed';
            else if (summary.errors > 0) result = 'processing_error';
            else if (summary.candidates > 0) result = 'candidates_existing';
            else if (summary.candidates === 0) result = 'no_candidates';
        }

        return res.json({
            liveId: id,
            hasPublishedSetlist: Boolean(published.rows[0]?.exists),
            drafts: counts,
            sources: drafts.rows.map(row => ({
                id: row.id,
                status: row.status,
                source: row.source || null,
                songs: Array.isArray(row.parsed_json) ? row.parsed_json.map(item => ({
                    position: Number.isSafeInteger(item?.position) && item.position >= 0 ? item.position : null,
                    title: typeof item?.title === 'string' && item.title.trim() ? item.title : null,
                })) : null,
                urls: [...new Set([row.source_url, ...(Array.isArray(row.source_urls) ? row.source_urls : [])]
                    .filter(url => typeof url === 'string' && /^https?:\/\//i.test(url)))],
            })),
            latestAttempt: { at: latest?.created_at || null, scope: runId ? 'run' : latest ? 'query' : 'unknown', result, summary },
        });
    } catch (_) {
        console.error('[logs] Live collection status fetch failed');
        return res.status(500).json({ message: '収集状態の取得に失敗しました' });
    }
});

// 週間分析データ取得
router.get('/analysis', async (req, res) => {
    try {
        // 過去7日間の統計
        const stats = await db.query(`
            SELECT 
                event_type,
                COUNT(*) as count,
                COUNT(DISTINCT ip_address) as unique_ips
            FROM security_logs
            WHERE timestamp > NOW() - INTERVAL '7 days'
            GROUP BY event_type
            ORDER BY count DESC
        `);

        // 今日のログイン失敗数
        const todayFailures = await db.query(`
            SELECT COUNT(*) as count
            FROM security_logs
            WHERE event_type = 'login_failed'
                AND DATE(timestamp) = CURRENT_DATE
        `);

        // 疑わしいIPアドレス（過去24時間で5回以上失敗）
        const suspiciousIPs = await db.query(`
            SELECT 
                ip_address,
                COUNT(*) as failed_attempts,
                array_agg(DISTINCT user_email) as targeted_emails,
                MIN(timestamp) as first_attempt,
                MAX(timestamp) as last_attempt
            FROM security_logs
            WHERE event_type = 'login_failed'
                AND timestamp > NOW() - INTERVAL '24 hours'
            GROUP BY ip_address
            HAVING COUNT(*) >= 5
            ORDER BY failed_attempts DESC
        `);

        // 最も攻撃されているメールアドレス
        const targetedEmails = await db.query(`
            SELECT 
                user_email,
                COUNT(*) as attack_count
            FROM security_logs
            WHERE event_type = 'login_failed'
                AND timestamp > NOW() - INTERVAL '7 days'
                AND user_email IS NOT NULL
            GROUP BY user_email
            ORDER BY attack_count DESC
            LIMIT 5
        `);

        // 総ログ数
        const totalLogs = await db.query(`
            SELECT COUNT(*) as count FROM security_logs
        `);

        res.json({
            stats: stats.rows,
            todayFailures: parseInt(todayFailures.rows[0].count),
            suspiciousIPs: suspiciousIPs.rows,
            targetedEmails: targetedEmails.rows,
            totalLogs: parseInt(totalLogs.rows[0].count)
        });
    } catch (err) {
        console.error('[logs] Analysis fetch failed');
        res.status(500).json({ message: '分析データの取得に失敗しました' });
    }
});

// セキュリティログ一覧取得（ページネーション・フィルタ付き）
router.get('/security', async (req, res) => {
    try {
        const page  = Math.max(1, parseInt(req.query.page)  || 1);
        const limit = Math.min(100, parseInt(req.query.limit) || 50);
        const offset = (page - 1) * limit;
        const { event_type, days = 30 } = req.query;

        const conditions = [`timestamp > NOW() - INTERVAL '${parseInt(days)} days'`];
        const params = [];

        if (event_type) {
            params.push(event_type);
            conditions.push(`event_type = $${params.length}`);
        }

        const where = `WHERE ${conditions.join(' AND ')}`;

        const [logsResult, countResult] = await Promise.all([
            db.query(`
                SELECT id, timestamp, event_type, message, user_email, ip_address, details
                FROM security_logs
                ${where}
                ORDER BY timestamp DESC
                LIMIT $${params.length + 1} OFFSET $${params.length + 2}
            `, [...params, limit, offset]),
            db.query(`SELECT COUNT(*)::int AS total FROM security_logs ${where}`, params),
        ]);

        res.json({
            logs:  logsResult.rows,
            total: countResult.rows[0].total,
            page,
            limit,
        });
    } catch (err) {
        console.error('[logs] Security logs fetch failed');
        res.status(500).json({ message: 'セキュリティログの取得に失敗しました' });
    }
});

// 古いログの削除（30日以上前）
router.delete('/cleanup', async (req, res) => {
    try {
        const result = await db.query(`
            DELETE FROM security_logs
            WHERE timestamp < NOW() - INTERVAL '30 days'
            RETURNING id
        `);

        console.log(`Deleted ${result.rowCount} old security logs`);

        res.json({
            message: `${result.rowCount}件のログを削除しました`,
            deletedCount: result.rowCount
        });
    } catch (err) {
        console.error('[logs] Cleanup failed');
        res.status(500).json({ message: 'ログの削除に失敗しました' });
    }
});

module.exports = router;

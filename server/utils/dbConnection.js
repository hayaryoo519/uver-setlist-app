// DB接続が切れても、プロセスを落とさずに切れた接続だけを捨てるための共通処理。

/**
 * プールが作る全接続に、破棄されるまで外れないerrorリスナーを1つ付ける。
 * pg-poolは貸出中の接続からerrorリスナーを外すため、これがないと
 * 貸出中の切断が未処理の'error'イベントになり、プロセスごと終了する。
 * 実行中のクエリは別途rejectされるので、呼び出し側は通常どおり失敗を扱える。
 */
function watchPool(pool) {
    pool.on('connect', client => {
        client.on('error', () => console.error('[db] Connection lost'));
    });
    // 待機中に切れた接続はpg-poolが取り除き済みで、記録は上のリスナーが行う。
    // このリスナーを外すと、待機中の切断でプロセスが終了する。
    pool.on('error', () => {});
    return pool;
}

/**
 * catch節用のROLLBACK。失敗しても例外を投げず、元のエラーの応答とreleaseへ進ませる。
 * ROLLBACKできなかった接続は閉じる。閉じた接続はrelease時にpg-poolが破棄する。
 */
async function rollback(client) {
    try {
        await client.query('ROLLBACK');
    } catch {
        client.end().catch(() => {});
    }
}

module.exports = { watchPool, rollback };

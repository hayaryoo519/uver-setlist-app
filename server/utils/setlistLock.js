// 同じ公演のセトリを DELETE -> INSERT で置き換える処理を直列化する。
// 後続のDELETEが先行コミット分の行を見落とし、新旧のセトリが混ざるのを防ぐ。
// 呼び出し側のトランザクション内で、DELETEより前に実行すること。
// FOR NO KEY UPDATE は参戦登録などの外部キー参照(FOR KEY SHARE)を待たせない。
async function lockLiveSetlist(client, liveId) {
    await client.query('SELECT id FROM lives WHERE id = $1 FOR NO KEY UPDATE', [liveId]);
}

module.exports = { lockLiveSetlist };

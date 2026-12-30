import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/apiClient';

type SourceSetlist = {
    id: number;
    status: string;
    source: string | null;
    songs: { position: number | null; title: string | null }[] | null;
    urls: string[];
};

type CollectionStatus = {
    hasPublishedSetlist: boolean;
    sources: SourceSetlist[];
};

const sourceLabel = (source: string | null) => {
    if (!source) return '取得元不明';
    if (source.toLowerCase() === 'x') return 'X';
    if (source.toLowerCase() === 'ocr') return '画像OCR';
    if (source.toLowerCase() === 'setlist.fm') return 'setlist.fm';
    return source;
};

export default function LiveSourceSetlists({ liveId, liveTitle, onClose }: {
    liveId: number; liveTitle: string; onClose: () => void;
}) {
    const [data, setData] = useState<CollectionStatus | null>(null);
    const [error, setError] = useState(false);
    const [reload, setReload] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        setData(null);
        setError(false);
        apiClient.get<CollectionStatus>(`/api/logs/collector/lives/${liveId}`, { signal: controller.signal })
            .then(setData)
            .catch(err => {
                if (!controller.signal.aborted) {
                    console.error('[LiveSourceSetlists] Failed to load source setlists', err);
                    setError(true);
                }
            });
        return () => controller.abort();
    }, [liveId, reload]);

    return <div className="modal-overlay" onClick={onClose}>
        <div className="modal-content" role="dialog" aria-modal="true" aria-label={`${liveTitle}の取得元セトリ`} onClick={event => event.stopPropagation()} style={{ maxWidth: '700px', maxHeight: '85vh', overflowY: 'auto' }}>
            <h2>{liveTitle}の取得元セトリ</h2>
            <p>保存済みの取得元候補です。公開済みセトリとは別の情報です。</p>
            {!data && !error && <p role="status">取得元セトリを読み込み中…</p>}
            {error && <div role="alert">取得元セトリを取得できませんでした。<button type="button" onClick={() => setReload(value => value + 1)}>再取得</button></div>}
            {data && <>
                <p>公開済みセトリ: {data.hasPublishedSetlist ? 'あり' : 'なし'}</p>
                {data.sources.length === 0 && <p>紐付いた取得元セトリはありません。</p>}
                {data.sources.map(source => <section key={source.id} style={{ borderTop: '1px solid #475569', padding: '12px 0' }}>
                    <h3>{sourceLabel(source.source)} <small>#{source.id}・{source.status}</small></h3>
                    {source.songs?.length ? <div>
                        {source.songs.map((song, index) => <div key={index}>
                            {song.position === null ? '曲順不明' : `保存位置 ${song.position}`}: {song.title || '曲名不明'}
                        </div>)}
                    </div> : <p>曲順不明（保存済みの曲一覧なし）</p>}
                    {source.urls.length > 0 && <div>元リンク: {source.urls.filter(url => /^https?:\/\//i.test(url)).map((url, index) => <div key={index}><a href={url} target="_blank" rel="noopener noreferrer">{url}</a></div>)}</div>}
                </section>)}
            </>}
            <div className="modal-actions"><button type="button" className="btn-cancel" onClick={onClose}>閉じる</button></div>
        </div>
    </div>;
}

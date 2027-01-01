import React, { useState } from 'react';
import { useParams, Link, useNavigate, useLocation } from 'react-router-dom';
import { useAttendance } from '../hooks/useAttendance';
import { useAuth } from '../contexts/AuthContext';
import { useLiveDetail } from '../hooks/queries/useLives';
import CorrectionModal from '../components/CorrectionModal';
import { AlertTriangle, Tag, MapPin, Check, Plus, Star, Music, Sparkles, LogIn, ArrowLeft } from 'lucide-react';
import SEO from '../components/SEO';
import LiveMetadataBadges from '../components/LiveMetadataBadges';
import SpotifyPlaylistButton from '../components/Spotify/SpotifyPlaylistButton';
import YoutubePlaylistButton from '../components/Youtube/YoutubePlaylistButton';
import { Youtube as YoutubeIcon } from 'lucide-react';

function LiveDetail() {
    const { id } = useParams();
    const liveId = id ? parseInt(id, 10) : 0;
    const { data: live = null, isLoading: loading } = useLiveDetail(id);
    const { isAttended, addLive, removeLive, loading: attendanceLoading } = useAttendance();
    const { currentUser } = useAuth();
    const [isCorrectionModalOpen, setIsCorrectionModalOpen] = useState(false);
    const [activePlatform, setActivePlatform] = useState<'spotify' | 'youtube'>('youtube');
    const navigate = useNavigate();
    const location = useLocation();

    const handleCorrectionClick = () => {
        if (!currentUser) {
            navigate('/login', { state: { from: location } });
            return;
        }
        setIsCorrectionModalOpen(true);
    };

    const handleToggleAttendance = async () => {
        let success;
        if (isAttended(liveId)) {
            success = await removeLive(liveId);
        } else {
            success = await addLive(liveId);
        }

        if (!success) {
            const shouldLogin = window.confirm("参戦記録をつけるにはログインが必要です。\nログインページに移動しますか？");
            if (shouldLogin) {
                navigate('/login', { state: { from: location } });
            }
        }
    };

    if (loading) {
        return <div className="container" style={{ paddingTop: '100px', textAlign: 'center' }}>Loading...</div>;
    }

    if (!live) {
        return <div className="container" style={{ paddingTop: '100px', textAlign: 'center' }}>ライブが見つかりません</div>;
    }

    const setlist = live.setlist || [];
    const mainTitle = live.tour_name || live.title || "Unknown Live";

    // Determine back link destination
    const backLink = location.state?.from || '/lives';
    let backLabel = 'アーカイブに戻る';
    if (backLink === '/dashboard') backLabel = 'ダッシュボードに戻る';
    else if (backLink === '/mypage') backLabel = 'My Pageに戻る';
    else if (backLink.startsWith('/song/')) backLabel = '楽曲詳細に戻る';

    const handleBack = (e: React.MouseEvent) => {
        e.preventDefault();
        // 戻るボタンがブラウザバック（POP）として機能するように navigate(-1) を使用する。
        // これにより、ScrollToTop の除外ロジックと useScrollRestoration スクリプトが正しく動作する。
        if (location.state?.from) {
            navigate(-1);
        } else {
            navigate('/lives');
        }
    };

    // Determine badge type based on 3 choices
    const badge = (() => {
        if (live.type === 'FESTIVAL') return { text: 'FES', className: 'bg-[#10b981] text-black border-none' };
        if (live.type === 'EVENT') return { text: 'EVENT', className: 'bg-[#8b5cf6] text-white border-none' };
        return { text: 'ONE-MAN', className: 'bg-[#d4af37] text-black border-none' };
    })();

    return (
        <div className="min-h-screen bg-slate-900 text-white fade-in pb-20" style={{ paddingTop: '100px' }}>
            <SEO
                title={`${mainTitle} (${new Date(live.date).toLocaleDateString()})`}
                description={`UVERworld ${mainTitle} @ ${live.venue} Setlist and Live Report.`}
            />

            <div className="max-w-3xl mx-auto px-6">
                <div className="flex justify-between items-center mb-10">
                    <button
                        onClick={handleBack}
                        className="flex items-center gap-2 text-slate-500 hover:text-white transition-all group"
                    >
                        <div className="w-8 h-8 rounded-full border border-slate-800 flex items-center justify-center group-hover:border-slate-600 transition-colors">
                            <ArrowLeft size={16} aria-hidden="true" />
                        </div>
                        <span className="text-sm font-medium">{backLabel}</span>
                    </button>

                    <button
                        onClick={handleToggleAttendance}
                        disabled={attendanceLoading}
                        className={`px-5 py-2 rounded-full text-xs font-bold transition-all duration-300 flex items-center gap-2
                            ${isAttended(liveId)
                                ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                                : 'bg-slate-800 text-slate-400 border border-slate-700 hover:border-slate-500'}`}
                    >
                        {isAttended(liveId) ? <Check size={14} /> : <Plus size={14} />}
                        {isAttended(liveId) ? '参戦済' : '参戦記録'}
                    </button>
                </div>

                {/* Header Section */}
                <header className="mb-12">
                    <div className="flex items-center gap-3 mb-4">
                        <span className={`text-[10px] font-black tracking-widest uppercase px-2 py-0.5 rounded ${badge.className}`}>
                            {badge.text}
                        </span>
                        <div className="h-px flex-1 bg-slate-800"></div>
                        <span className="text-base font-bold font-mono text-slate-400">
                            {new Date(live.date.split('T')[0].replace(/-/g, '/')).toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' }).replaceAll('/', '.')}
                        </span>
                    </div>

                    <h1 className="text-4xl md:text-5xl font-bold mb-6 font-oswald text-white uppercase tracking-tight leading-tight">
                        {mainTitle}
                    </h1>

                    <div className="flex flex-wrap items-center gap-6 text-slate-300">
                        <div className="flex items-center gap-2 text-lg">
                            <MapPin size={20} className="text-blue-500" />
                            <span className="text-white font-bold tracking-wide">{live.venue}</span>
                        </div>
                        {((live.title && live.title !== mainTitle) || live.special_note) && (
                            <div className="flex items-center gap-4">
                                {live.title && live.title !== mainTitle && (
                                    <div className="text-blue-200/80 text-sm font-medium flex items-center gap-2 bg-blue-500/5 px-3 py-1 rounded-lg border border-blue-500/10">
                                        <Tag size={14} /> {live.title}
                                    </div>
                                )}
                                {live.special_note && (
                                    <div className="text-amber-400/90 text-sm font-bold flex items-center gap-2 bg-amber-400/5 px-3 py-1 rounded-lg border border-amber-400/10">
                                        <Star size={14} fill="currentColor" />
                                        {live.special_note}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                    <LiveMetadataBadges tags={live.tags} metadata={live.metadata} />
                </header>

                <div className="setlist bg-slate-800/20 rounded-3xl p-4 md:p-8 border border-slate-800/50">
                    <div className="mb-8 flex items-center justify-between">
                        <h2 className="text-xs font-black tracking-[0.3em] text-slate-500 uppercase">SETLIST PERFORMANCE</h2>
                        <div className="text-[10px] font-mono text-slate-600">{setlist.length} TRACKS</div>
                    </div>

                    {setlist.length > 0 ? (
                        <div className="space-y-1">
                            {setlist.map((song, index) => {
                                const isEncore = song.note === 'Encore';
                                const showEncoreHeader = isEncore && (index === 0 || setlist[index - 1].note !== 'Encore');

                                return (
                                    <React.Fragment key={index}>
                                        {showEncoreHeader && (
                                            <div className="flex items-center justify-center my-8">
                                                <div className="h-px flex-1 bg-slate-800"></div>
                                                <span className="px-6 text-[10px] font-black tracking-[0.5em] text-slate-400">ENCORE</span>
                                                <div className="h-px flex-1 bg-slate-800"></div>
                                            </div>
                                        )}
                                        <div className="group flex items-center py-4 px-5 rounded-2xl hover:bg-white/5 transition-all duration-300 border border-transparent hover:border-slate-800 hover:scale-[1.01] active:scale-95 shadow-lg hover:shadow-blue-500/5">
                                            {/* Song Number (Replaces Thumbnail) */}
                                            <div className="w-10 h-10 flex items-center justify-center font-mono text-sm font-black text-slate-500 group-hover:text-blue-500 transition-colors bg-slate-900/50 rounded-xl border border-slate-800/50 mr-5 flex-shrink-0 group-hover:border-blue-500/30">
                                                {/* 曲順0は冒頭SE。曲順がない場合だけ並び順で補う */}
                                                {song.position === 0 ? 'SE' : String(song.position || index + 1).padStart(2, '0')}
                                            </div>

                                            <div className="flex-1 min-w-0">
                                                <Link
                                                    to={`/song/${encodeURIComponent(song.title.replace(/\s+/g, ''))}`}
                                                    state={{ from: location.pathname }}
                                                    className="inline-block text-lg md:text-xl font-black text-slate-200 group-hover:text-white transition-colors tracking-wide truncate max-w-full"
                                                >
                                                    {song.title}
                                                </Link>
                                            </div>
                                            {song.note && song.note !== 'Encore' && (
                                                <span className="ml-2 text-[8px] md:text-[10px] font-bold text-blue-400/80 bg-blue-400/5 px-2 py-0.5 md:px-2.5 md:py-1 rounded tracking-wider uppercase border border-blue-400/10 whitespace-nowrap">
                                                    {song.note}
                                                </span>
                                            )}
                                        </div>
                                    </React.Fragment>
                                );
                            })}
                        </div>
                    ) : live.setlist_status === 'UNKNOWN_SETLIST' ? (
                        <div className="text-center py-20 bg-amber-500/5 rounded-2xl border border-dashed border-amber-500/20">
                            <div className="inline-flex items-center gap-2 text-amber-400/80 mb-3">
                                <Music size={20} />
                                <span className="text-xs font-black tracking-[0.3em] uppercase">Setlist Unknown</span>
                            </div>
                            <p className="text-slate-400 text-sm max-w-xs mx-auto leading-relaxed">
                                このライブのセットリストは未登録です。<br />
                                情報をお持ちの方は「不備を報告する」からお知らせください。
                            </p>
                        </div>
                    ) : (
                        <div className="text-center py-20 text-slate-600 bg-slate-900/40 rounded-2xl border border-dashed border-slate-800">
                            <p className="font-medium">SETLIST DATA NOT FOUND</p>
                        </div>
                    )}
                </div>

                {/* プレイリスト作成セクション */}
                {setlist.length > 0 && (
                    <div className="mt-8 border-t border-slate-800 pt-8">
                        <div className="flex items-center justify-between mb-6">
                            <h2 className="text-xs font-black tracking-[0.3em] text-slate-500 uppercase">Streaming Integration</h2>
                            
                            <div className="flex bg-slate-900/80 p-1 rounded-xl border border-slate-800">
                                {/* Spotify は非表示
                                <button 
                                    onClick={() => setActivePlatform('spotify')}
                                    className={`px-4 py-1.5 rounded-lg text-[10px] font-black transition-all flex items-center gap-2
                                        ${activePlatform === 'spotify' 
                                            ? 'bg-emerald-500 text-black shadow-lg shadow-emerald-500/20' 
                                            : 'text-slate-500 hover:text-slate-300'}`}
                                >
                                    <Music size={12} /> Spotify
                                </button>
                                */}
                                <button 
                                    onClick={() => setActivePlatform('youtube')}
                                    className={`px-4 py-1.5 rounded-lg text-[10px] font-black transition-all flex items-center gap-2
                                        ${activePlatform === 'youtube' 
                                            ? 'bg-red-600 text-white shadow-lg shadow-red-600/20' 
                                            : 'text-slate-500 hover:text-slate-300'}`}
                                >
                                    <YoutubeIcon size={12} /> YouTube Music
                                </button>
                            </div>
                        </div>

                        {currentUser ? (
                            activePlatform === 'spotify' ? (
                                <div className="text-center py-4 text-slate-500 text-xs">Spotify機能は現在停止中です。</div>
                            ) : (
                                <YoutubePlaylistButton liveId={liveId} />
                            )
                        ) : (
                            <div className="mt-4 p-6 bg-slate-900/50 rounded-2xl border border-dashed border-slate-800 text-center">
                                <p className="text-xs text-slate-400 mb-4 leading-relaxed">
                                    プレイリスト作成機能を利用するにはログインが必要です。<br />
                                    Crewアカウントを作成して、ワンクリックでセトリを持ち帰りましょう。
                                </p>
                                <Link 
                                    to="/login" 
                                    state={{ from: location }}
                                    className="inline-flex items-center gap-2 px-6 py-2.5 bg-white text-black text-[10px] font-black rounded-full hover:bg-slate-200 transition-all active:scale-95 shadow-lg shadow-white/10"
                                >
                                    <LogIn size={14} /> ログインして機能を開放
                                </Link>
                            </div>
                        )}

                        <div className="mt-4 p-4 bg-blue-500/5 border border-blue-500/10 rounded-2xl">
                            <p className="text-[10px] text-slate-500 leading-relaxed">
                                {activePlatform === 'spotify' 
                                    ? "Spotifyで楽曲が見つからない場合は、YouTube Musicタブをお試しください。YouTube版は公式Topic音源を優先して作成されます。"
                                    : "YouTube版は動画の仕様上、Spotify版よりも作成に時間がかかる場合があります。公式音源（Topic）を優先して追加します。"}
                            </p>
                        </div>
                    </div>
                )}

                {/* セトリ予想セクション */}
                <div className="mt-12">
                    {(() => {
                        const PREDICTION_START_DATE = new Date('2026/05/01');
                        const liveDate = new Date(live.date.split('T')[0].replace(/-/g, '/'));
                        const today = new Date();
                        today.setHours(0, 0, 0, 0);

                        // 過去のライブかどうか判定（セトリがあるか、日付が過去か）
                        const isPastLive = setlist.length > 0 || liveDate < today;

                        // 2026-05-01以前のライブで、予想が1件もない場合は非表示にする
                        // (ユーザー要望：5/1より前は機能がなかったのでボタンを出さない)
                        const predictionCount = Number(live.prediction_count || 0);
                        if (liveDate < PREDICTION_START_DATE && predictionCount === 0) {
                            return null;
                        }

                        // 過去のライブで、予想が1件もない場合も非表示にする（クリーンアップ用）
                        if (isPastLive && predictionCount === 0) {
                            return null;
                        }

                        return (
                            <Link
                                to={`/predictions?live_id=${liveId}`}
                                state={{ from: location.pathname }}
                                className="group block relative overflow-hidden bg-slate-800/55 border border-blue-500/20 hover:border-blue-500/50 rounded-xl p-8 transition-all duration-300"
                            >
                                <div className="absolute top-0 right-0 p-6 opacity-10 group-hover:opacity-20 transition-opacity">
                                    <Sparkles size={120} className="text-blue-400" />
                                </div>

                                <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
                                    <div>
                                        <div className="flex items-center gap-2 mb-3">
                                            <div className="bg-blue-500/20 p-2 rounded-lg">
                                                <Sparkles size={20} className="text-blue-400" />
                                            </div>
                                            <span className="text-xs font-black tracking-widest text-blue-400 uppercase">セトリ予想</span>
                                        </div>
                                        <h3 className="text-2xl font-bold text-white mb-2 group-hover:text-blue-300 transition-colors">
                                            {isPastLive ? "みんなのセトリ予想ランキング" : "このライブのセトリを予想しよう！"}
                                        </h3>
                                        <p className="text-slate-400 text-sm max-w-md">
                                            {isPastLive
                                                ? "ライブ開催前に投稿された、みんなのセトリ予想結果を見てみよう！"
                                                : "みんなの予想ランキングをチェックしたり、自分だけの最強のセットリストを投稿してシェアしよう。"}
                                        </p>
                                    </div>
                                </div>
                            </Link>
                        );
                    })()}
                </div>


                <div className="mt-16 text-center">
                    <p className="text-slate-500 text-sm mb-6 max-w-sm mx-auto leading-relaxed">
                        セットリストやライブ情報に誤りがある場合は、こちらからお知らせください。
                    </p>
                    <button
                        className={`inline-flex items-center gap-3 px-8 py-4 rounded-full text-sm font-black tracking-widest transition-all duration-300
                            ${!currentUser
                                ? 'bg-slate-800 text-slate-500 border border-slate-700'
                                : 'bg-white text-black hover:bg-blue-500 hover:text-white shadow-xl shadow-white/5'}`}
                        onClick={handleCorrectionClick}
                    >
                        <AlertTriangle size={16} />
                        {currentUser ? '不備を報告する' : 'ログインして報告'}
                    </button>
                </div>
            </div>
            <CorrectionModal
                isOpen={isCorrectionModalOpen}
                onClose={() => setIsCorrectionModalOpen(false)}
                liveId={liveId}
                liveDate={live.date}
                liveVenue={live.venue}
                liveTitle={mainTitle}
            />
        </div>
    );
}

export default LiveDetail;

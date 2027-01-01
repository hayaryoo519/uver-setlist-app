import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Search, Plus, Trash2, Save, X, ArrowUp, ArrowDown, Edit2, GripVertical, Replace, CheckCircle, ListMusic, ChevronUp, ChevronDown } from 'lucide-react';
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

import BulkImportModal from './BulkImportModal';
import SetlistSortableItem from './SetlistSortableItem';
import SongSelector from './SongSelector';
import { apiClient } from '../../lib/apiClient';


const SetlistEditor = ({ liveId, onClose, liveDate, liveTitle, onEditLive }) => {
    const [live, setLive] = useState(null);
    const [currentSetlist, setCurrentSetlist] = useState([]);
    const [allSongs, setAllSongs] = useState([]);
    const [searchTerm, setSearchTerm] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [showBulkImport, setShowBulkImport] = useState(false);

    // Index of the song currently being replaced (null if adding new)
    const [editingIndex, setEditingIndex] = useState(null);

    // トースト通知
    const [toast, setToast] = useState(null);
    // セトリストプレビュー表示フラグ
    const [showSetlistPreview, setShowSetlistPreview] = useState(false);
    // セトリスト側のスクロールコンテナ参照
    const setlistScrollRef = useRef(null);

    // 曲順0の印（openingSe）は行に付け、その行が先頭にある間だけ0から始める（ドラフト取り込みと同じ扱い）
    const firstPosition = currentSetlist[0]?.openingSe ? 0 : 1;

    // 追加済み曲IDのセット（高速判定用）
    const addedSongIds = useMemo(() => new Set(currentSetlist.map(s => s.id)), [currentSetlist]);

    // トースト表示ヘルパー
    const showToast = useCallback((message) => {
        setToast(message);
        setTimeout(() => setToast(null), 2500);
    }, []);

    const sensors = useSensors(
        useSensor(PointerSensor, {
            // タップとドラッグを区別：8px以上移動しないとドラッグ開始しない
            activationConstraint: { distance: 8 },
        }),
        useSensor(TouchSensor, {
            // モバイルタッチ：250ms長押しでドラッグ開始（短いタップは削除等のボタン操作として処理）
            activationConstraint: { delay: 250, tolerance: 5 },
        }),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    useEffect(() => {
        fetchData();
    }, [liveId]);

    const fetchData = async () => {
        setIsLoading(true);
        try {
            const [liveData, songsData] = await Promise.all([
                apiClient.get(`/api/lives/${liveId}`),
                apiClient.get('/api/songs'),
            ]);

            setLive(liveData);
            if (liveData.setlist) {
                setCurrentSetlist(liveData.setlist.map((item, index) => ({
                    id: item.song_id,
                    title: item.title,
                    openingSe: index === 0 && item.position === 0,
                    tempId: `item-${item.song_id}-${Math.random()}`
                })));
            }

            setAllSongs(songsData);
        } catch (err) {
            console.error(err);
            alert("Failed to load data");
        } finally {
            setIsLoading(false);
        }
    };

    const handleAddOrSwapSong = (song) => {
        if (editingIndex !== null) {
            // Swap Mode
            const newList = [...currentSetlist];
            newList[editingIndex] = {
                ...song,
                openingSe: currentSetlist[editingIndex].openingSe,
                tempId: `item-${song.id}-${Math.random()}`
            };
            setCurrentSetlist(newList);
            setEditingIndex(null); // Exit edit mode
        } else {
            // Add Mode
            const isAdded = addedSongIds.has(song.id);
            if (isAdded) {
                // すでに追加されている場合は取り消し（削除）
                const newList = currentSetlist.filter(s => s.id !== song.id);
                setCurrentSetlist(newList);
                showToast(`「${song.title}」を取り消しました`);
            } else {
                // 新規追加
                const newTempId = `item-${song.id}-${Math.random()}`;
                setCurrentSetlist([...currentSetlist, { ...song, tempId: newTempId }]);

                // トースト通知
                showToast(`「${song.title}」を追加しました（#${currentSetlist.length + firstPosition}）`);
                // 追加後にリスト末尾へ自動スクロール
                setTimeout(() => {
                    if (setlistScrollRef.current) {
                        setlistScrollRef.current.scrollTo({ top: setlistScrollRef.current.scrollHeight, behavior: 'smooth' });
                    }
                }, 100);
            }
        }
    };

    // 編集中のリストの末尾へ追加する。DBへの保存は「Save Setlist」で行う。
    const handleBulkImport = (_liveId, importedSongs) => {
        const newItems = importedSongs.map(({ songId, title, openingSe }) => ({
            id: songId,
            title,
            openingSe,
            tempId: `item-${songId}-${Math.random()}`
        }));
        setCurrentSetlist(prev => [...prev, ...newItems]);
        setShowBulkImport(false);
    };

    const handleRemoveSong = (index) => {
        const newList = [...currentSetlist];
        newList.splice(index, 1);
        setCurrentSetlist(newList);
        if (editingIndex === index) setEditingIndex(null);
    };

    const handleDragEnd = (event) => {
        const { active, over } = event;
        if (active.id !== over.id) {
            setCurrentSetlist((items) => {
                const oldIndex = items.findIndex((item) => item.tempId === active.id);
                const newIndex = items.findIndex((item) => item.tempId === over.id);
                return arrayMove(items, oldIndex, newIndex);
            });
        }
    };

    const handleMoveSong = (index, direction) => {
        if (direction === 'up' && index === 0) return;
        if (direction === 'down' && index === currentSetlist.length - 1) return;

        const targetIndex = direction === 'up' ? index - 1 : index + 1;
        const newList = [...currentSetlist];
        const temp = newList[index];
        newList[index] = newList[targetIndex];
        newList[targetIndex] = temp;
        setCurrentSetlist(newList);
    };

    const handleSave = async () => {
        setIsSaving(true);
        try {
            const songIds = currentSetlist.map(s => s.id);
            await apiClient.put(`/api/lives/${liveId}/setlist`, { songs: songIds, firstPosition });
            alert("Setlist saved successfully!");
            onClose();
        } catch (err) {
            console.error(err);
            alert("Error saving setlist");
        } finally {
            setIsSaving(false);
        }
    };

    const filteredSongs = allSongs.filter(s =>
        s.title.toLowerCase().includes(searchTerm.toLowerCase())
    ).slice(0, 10);

    if (isLoading) return <div className="p-4">Loading editor...</div>;

    return (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 p-4">
            <div className="bg-slate-900 rounded-lg w-full max-w-4xl h-[90vh] flex flex-col border border-slate-700 shadow-2xl">
                {/* ヘッダー */}
                <div className="p-3 md:p-4 border-b border-slate-700 flex flex-wrap justify-between items-center gap-2 bg-slate-800 rounded-t-lg">
                    <div className="min-w-0">
                        <h2 className="text-lg md:text-xl font-bold text-white flex items-center gap-2">
                            Setlist Editor
                            <span className="text-xs md:text-sm font-normal text-slate-400 bg-slate-700 px-2 py-1 rounded truncate max-w-[200px] md:max-w-none">
                                {liveDate} {liveTitle}
                            </span>
                        </h2>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <button onClick={() => setShowBulkImport(true)} className="flex items-center gap-1 md:gap-2 bg-blue-600 hover:bg-blue-500 text-white px-2 md:px-4 py-2 rounded font-medium transition-colors text-sm">
                            <ArrowDown size={16} /> <span className="hidden md:inline">Bulk Import</span>
                        </button>
                        <button onClick={onEditLive} className="flex items-center gap-1 md:gap-2 bg-slate-700 hover:bg-slate-600 text-white px-2 md:px-4 py-2 rounded font-medium transition-colors text-sm">
                            <Edit2 size={16} /> <span className="hidden md:inline">Edit Details</span>
                        </button>
                        <button onClick={handleSave} disabled={isSaving} className="flex items-center gap-1 md:gap-2 bg-emerald-600 hover:bg-emerald-500 text-white px-2 md:px-4 py-2 rounded font-medium transition-colors text-sm">
                            <Save size={16} /> {isSaving ? '...' : <span className="hidden md:inline">Save Setlist</span>}
                        </button>
                        <button onClick={onClose} className="p-2 hover:bg-slate-700 rounded text-slate-400 hover:text-white transition-colors">
                            <X size={20} />
                        </button>
                    </div>
                </div>

                {/* Content */}
                <div className="flex-1 overflow-hidden flex flex-col md:flex-row">

                    {/* LEFT: Current Setlist (Droppable) */}
                    <div ref={setlistScrollRef} className="flex-1 overflow-y-auto p-4 border-r border-slate-700">
                        <div className="flex justify-between items-center mb-4">
                            <h3 className="text-slate-400 font-bold uppercase text-xs tracking-wider">Current List ({currentSetlist.length} Songs)</h3>
                            {editingIndex !== null && (
                                <div className="text-xs text-yellow-400 flex items-center gap-2 bg-yellow-400/10 px-2 py-1 rounded border border-yellow-400/20">
                                    <Replace size={12} />
                                    Select a song from the right to replace #{editingIndex + firstPosition}
                                    <button onClick={() => setEditingIndex(null)} className="ml-2 text-slate-400 hover:text-white"><X size={12} /></button>
                                </div>
                            )}
                        </div>

                        {currentSetlist.length === 0 ? (
                            <div className="text-center py-20 text-slate-600 border-2 border-dashed border-slate-800 rounded-lg">
                                No songs in setlist yet.<br />Search and add songs from the right panel.
                            </div>
                        ) : (
                            <DndContext
                                sensors={sensors}
                                collisionDetection={closestCenter}
                                onDragEnd={handleDragEnd}
                            >
                                <SortableContext
                                    items={currentSetlist.map(s => s.tempId)}
                                    strategy={verticalListSortingStrategy}
                                >
                                    <div className="space-y-2 pb-20">
                                        {currentSetlist.map((song, index) => (
                                            <SetlistSortableItem
                                                key={song.tempId}
                                                id={song.tempId}
                                                song={song}
                                                index={index + firstPosition - 1}
                                                onRemove={() => handleRemoveSong(index)}
                                                onEditStart={() => setEditingIndex(index)}
                                                isEditingTarget={editingIndex === index}
                                            />
                                        ))}
                                    </div>
                                </SortableContext>
                            </DndContext>
                        )}
                    </div>

                    {/* RIGHT: Song Selector */}
                    <SongSelector
                        songs={filteredSongs}
                        searchTerm={searchTerm}
                        onSearchChange={setSearchTerm}
                        onSelect={handleAddOrSwapSong}
                        isEditing={editingIndex !== null}
                        editingIndex={editingIndex}
                        addedSongIds={addedSongIds}
                        showSetlistPreview={showSetlistPreview}
                        onTogglePreview={() => setShowSetlistPreview(!showSetlistPreview)}
                        currentSetlistCount={currentSetlist.length}
                        currentSetlist={currentSetlist}
                        firstPosition={firstPosition}
                        onMoveSong={handleMoveSong}
                    />
                </div>

                {/* Bulk Import Modal */}
                {showBulkImport && (
                    <BulkImportModal
                        onClose={() => setShowBulkImport(false)}
                        onImport={handleBulkImport}
                        allSongs={allSongs}
                        lives={live ? [live] : []}
                        initialLiveId={liveId}
                        appendTo={currentSetlist}
                    />
                )}

                {/* トースト通知 */}
                {toast && (
                    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-emerald-600 text-white px-6 py-3 rounded-lg shadow-2xl text-sm font-medium z-[60] animate-bounce-in"
                        style={{ animation: 'toastSlideUp 0.3s ease-out' }}>
                        {toast}
                    </div>
                )}

                <style>{`
                    @keyframes toastSlideUp {
                        from { opacity: 0; transform: translate(-50%, 20px); }
                        to { opacity: 1; transform: translate(-50%, 0); }
                    }
                `}</style>
            </div>
        </div>
    );
};

export default SetlistEditor;

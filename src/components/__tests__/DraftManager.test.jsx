import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DraftManager from '../Admin/DraftManager';
import { apiClient } from '../../lib/apiClient';

vi.mock('../../lib/apiClient', () => ({
    apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }
}));

const songs = [{ id: 1, title: 'Touch off' }];
const lives = [{ id: 7, tour_name: 'Fixture Tour', date: '2026-01-01', venue: 'Hall', setlist: [] }];

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    apiClient.get.mockResolvedValue([{
        id: 1, status: 'pending', source: 'manual', raw_text: 'x', live_id: 7,
        confidence: 0.9, created_at: '2026-01-01', parsed_json: [{ position: 1, title: 'Touch off' }]
    }]);
});
afterEach(() => vi.restoreAllMocks());

const commitDraft = async (onSetlistImported) => {
    const view = render(<DraftManager lives={lives} allSongs={songs} onSetlistImported={onSetlistImported} />);
    fireEvent.click(await screen.findByRole('button', { name: /取り込み/ }));
    fireEvent.click(screen.getByRole('button', { name: /解析して次へ/ }));
    fireEvent.click(screen.getByRole('button', { name: /最終確認へ/ }));
    fireEvent.click(screen.getByRole('button', { name: 'セットリストを確定' }));
    return view;
};

it('確定失敗の通知をモーダルと下部ナビより前面に表示し、操作を妨げない', async () => {
    apiClient.post.mockRejectedValue(new Error('確定処理に失敗しました'));
    const { container } = await commitDraft();

    const toast = await screen.findByText('確定処理に失敗しました');
    const commit = screen.getByRole('button', { name: 'セットリストを確定' });
    const overlay = commit.closest('.fixed');
    const modalZIndex = Number(overlay.className.match(/z-\[(\d+)\]/)[1]);

    // 祖先のスタッキングコンテキストに閉じ込められず、モーダルと同じbody直下で比較される。
    expect(container).not.toContainElement(toast);
    expect(toast.parentElement).toBe(document.body);
    expect(overlay.parentElement).toBe(document.body);
    expect(Number(toast.style.zIndex)).toBeGreaterThan(Math.max(modalZIndex, 1000));
    expect(toast.style.pointerEvents).toBe('none');
    // モーダル下部のボタンを隠さないよう、画面上部に固定する。
    expect(toast.style.top).toBe('24px');
    expect(toast.style.bottom).toBe('');

    fireEvent.click(commit);
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(screen.queryByRole('button', { name: 'セットリストを確定' })).not.toBeInTheDocument();
});

it('確定成功時はモーダルを閉じて通知し、一覧を再取得する', async () => {
    apiClient.post.mockResolvedValue({});
    const onSetlistImported = vi.fn();
    await commitDraft(onSetlistImported);

    expect(await screen.findByText('セットリストを確定しました')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'セットリストを確定' })).not.toBeInTheDocument();
    expect(onSetlistImported).toHaveBeenCalledWith(7);
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(2));
});

it('続けて出した通知も3秒間表示し、アンマウント時にタイマーを残さない', async () => {
    apiClient.post.mockRejectedValueOnce(new Error('1件目の失敗')).mockRejectedValueOnce(new Error('2件目の失敗'));
    const { unmount } = render(<DraftManager lives={lives} allSongs={songs} />);
    const parse = await screen.findByRole('button', { name: /GPT整形/ });

    vi.useFakeTimers();
    try {
        await act(async () => { fireEvent.click(parse); });
        expect(screen.getByText('1件目の失敗')).toBeInTheDocument();
        await act(async () => { vi.advanceTimersByTime(2000); });
        await act(async () => { fireEvent.click(parse); });
        // 1件目の期限（3秒）を過ぎても、2件目は表示開始から3秒間残る。
        await act(async () => { vi.advanceTimersByTime(2999); });
        expect(screen.getByText('2件目の失敗')).toBeInTheDocument();
        await act(async () => { vi.advanceTimersByTime(1); });
        expect(screen.queryByText('2件目の失敗')).not.toBeInTheDocument();

        apiClient.post.mockRejectedValueOnce(new Error('3件目の失敗'));
        await act(async () => { fireEvent.click(parse); });
        expect(screen.getByText('3件目の失敗')).toBeInTheDocument();
        const pending = vi.getTimerCount();
        expect(pending).toBeGreaterThan(0);
        unmount();
        expect(vi.getTimerCount()).toBe(pending - 1);
    } finally {
        vi.useRealTimers();
    }
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LiveSourceSetlists from '../Admin/LiveSourceSetlists';

const get = vi.fn();
vi.mock('../../lib/apiClient', () => ({ apiClient: { get: (...args: unknown[]) => get(...args) } }));

beforeEach(() => get.mockReset());

describe('公演の取得元セトリ', () => {
    it('保存済みの候補を公開済みセトリと区別して表示する', async () => {
        get.mockResolvedValue({ hasPublishedSetlist: true, sources: [
            { id: 7, status: 'pending', source: 'x', songs: [{ position: 1, title: 'Song A' }, { position: null, title: null }], urls: ['https://x.com/post/1'] },
            { id: 8, status: 'approved', source: null, songs: null, urls: [] },
        ] });
        render(<LiveSourceSetlists liveId={42} liveTitle="Fixture Tour" onClose={vi.fn()} />);
        expect(await screen.findByText(/保存位置 1: Song A/)).toBeInTheDocument();
        expect(screen.getByText('公開済みセトリ: あり')).toBeInTheDocument();
        expect(screen.getByText(/取得元不明/)).toBeInTheDocument();
        expect(screen.getByText(/曲順不明（保存済みの曲一覧なし）/)).toBeInTheDocument();
        expect(screen.getByText(/曲順不明:/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'https://x.com/post/1' })).toHaveAttribute('href', 'https://x.com/post/1');
        expect(get).toHaveBeenCalledWith('/api/logs/collector/lives/42', expect.any(Object));
    });

    it('取得失敗を空候補と扱わず再取得できる', async () => {
        get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ hasPublishedSetlist: false, sources: [] });
        render(<LiveSourceSetlists liveId={42} liveTitle="Fixture Tour" onClose={vi.fn()} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('取得元セトリを取得できませんでした');
        fireEvent.click(screen.getByRole('button', { name: '再取得' }));
        await waitFor(() => expect(screen.getByText('紐付いた取得元セトリはありません。')).toBeInTheDocument());
    });
});

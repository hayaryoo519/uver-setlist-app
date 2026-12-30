import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SetlistEditor from '../Admin/SetlistEditor';
import { apiClient } from '../../lib/apiClient';

vi.mock('../../lib/apiClient', () => ({ apiClient: { get: vi.fn(), put: vi.fn() } }));

const songs = [
    { id: 1, title: 'Touch off' },
    { id: 2, title: 'THEORY' },
    { id: 3, title: 'IMPACT' }
];
const live = {
    id: 7, tour_name: 'Fixture Tour', date: '2026-01-01', venue: 'Hall',
    setlist: [{ song_id: 1, title: 'Touch off', position: 1 }, { song_id: 2, title: 'THEORY', position: 2 }]
};

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    apiClient.get.mockImplementation(url => Promise.resolve(url === '/api/songs' ? songs : live));
    apiClient.put.mockResolvedValue({});
});
afterEach(() => vi.restoreAllMocks());

const openImport = async (text) => {
    render(<SetlistEditor liveId={7} liveDate="2026/1/1" liveTitle="Fixture Tour" onClose={() => {}} onEditLive={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Bulk Import/ }));
    fireEvent.change(screen.getByPlaceholderText(/CHANCE!/), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: /解析して次へ/ }));
    fireEvent.click(screen.getByRole('button', { name: /最終確認へ/ }));
};
const confirmButton = () => screen.getByRole('button', { name: '編集中のリストに追加' });

it('編集中の公演に固定し、既存曲を残したまま新しい曲だけを追加して保存する', async () => {
    await openImport('1. Touch off\n2. IMPACT');

    const select = screen.getByRole('combobox');
    expect(select).toBeDisabled();
    expect(select).toHaveValue('7');
    expect(screen.getByText('既にリストにある曲は追加しません: Touch off')).toBeInTheDocument();

    fireEvent.click(confirmButton());
    expect(screen.getByText('Current List (3 Songs)')).toBeInTheDocument();
    expect(apiClient.put).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Save Setlist/ }));
    await waitFor(() => expect(apiClient.put).toHaveBeenCalledWith('/api/lives/7/setlist', { songs: [1, 2, 3] }));
});

it('未登録の曲が残る間は確定させず、行を削除すると確定できる', async () => {
    await openImport('1. IMPACT\n2. 未知の曲');
    expect(confirmButton()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('未知の曲');

    fireEvent.click(screen.getByRole('button', { name: '戻る' }));
    fireEvent.click(screen.getAllByTitle('削除').at(-1));
    fireEvent.click(screen.getByRole('button', { name: /最終確認へ/ }));
    fireEvent.click(confirmButton());
    expect(screen.getByText('Current List (3 Songs)')).toBeInTheDocument();
});

it('紐付けを解除した行も未登録として扱い、確認画面を表示できる', async () => {
    await openImport('1. IMPACT');
    fireEvent.click(screen.getByRole('button', { name: '戻る' }));
    fireEvent.click(screen.getByTitle('紐付けを解除'));
    fireEvent.click(screen.getByRole('button', { name: /最終確認へ/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('IMPACT');
    expect(confirmButton()).toBeDisabled();
});

it('全曲が既にリストにある場合は追加させない', async () => {
    await openImport('1. Touch off\n2. THEORY');
    expect(confirmButton()).toBeDisabled();
});

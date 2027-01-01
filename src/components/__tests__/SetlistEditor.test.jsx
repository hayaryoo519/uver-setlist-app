import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SetlistEditor from '../Admin/SetlistEditor';
import { apiClient } from '../../lib/apiClient';

vi.mock('../../lib/apiClient', () => ({ apiClient: { get: vi.fn(), put: vi.fn() } }));

const songs = [
    { id: 1, title: 'Touch off' },
    { id: 2, title: 'THEORY' },
    { id: 3, title: 'IMPACT' },
    { id: 5, title: 'SE OPENING' }
];
const live = {
    id: 7, tour_name: 'Fixture Tour', date: '2026-01-01', venue: 'Hall',
    setlist: [{ song_id: 1, title: 'Touch off', position: 1 }, { song_id: 2, title: 'THEORY', position: 2 }]
};

// jsdomにない、曲追加後の自動スクロールの代替
Element.prototype.scrollTo = () => {};

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    apiClient.get.mockImplementation(url => Promise.resolve(url === '/api/songs' ? songs : live));
    apiClient.put.mockResolvedValue({});
});
afterEach(() => vi.restoreAllMocks());

const openEditor = async (setlist = live.setlist) => {
    apiClient.get.mockImplementation(url => Promise.resolve(url === '/api/songs' ? songs : { ...live, setlist }));
    render(<SetlistEditor liveId={7} liveDate="2026/1/1" liveTitle="Fixture Tour" onClose={() => {}} onEditLive={() => {}} />);
    await screen.findByText(/Current List/);
};
const openImport = async (text, setlist) => {
    await openEditor(setlist);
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
    expect(screen.getByText('既にリストにある1曲は追加しません: Touch off')).toBeInTheDocument();

    fireEvent.click(confirmButton());
    expect(screen.getByText('Current List (3 Songs)')).toBeInTheDocument();
    expect(apiClient.put).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Save Setlist/ }));
    await waitFor(() => expect(apiClient.put).toHaveBeenCalledWith('/api/lives/7/setlist', { songs: [1, 2, 3], firstPosition: 1 }));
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

const withSe = [
    { song_id: 5, title: 'SE OPENING', position: 0 },
    { song_id: 1, title: 'Touch off', position: 1 },
    { song_id: 2, title: 'THEORY', position: 2 }
];
const search = (term) => fireEvent.change(screen.getByPlaceholderText(/曲名を入力/), { target: { value: term } });
const clickResult = (title) => fireEvent.click(screen.getByRole('button', { name: title }));
const expectSaved = async (songIds, firstPosition) => {
    fireEvent.click(screen.getByRole('button', { name: /Save Setlist/ }));
    await waitFor(() => expect(apiClient.put).toHaveBeenCalledWith('/api/lives/7/setlist', { songs: songIds, firstPosition }));
};
const previewRows = () => [...confirmButton().closest('.fixed').querySelectorAll('.font-mono.w-4')].map(number => number.parentElement.textContent);
const rowNumbers = () => screen.getAllByTitle('この曲を差し替える').map(button => button.closest('.group').querySelector('.font-mono').textContent);

it('曲順0のSEを0番のまま表示し、無変更でも0番で保存する', async () => {
    await openEditor(withSe);
    expect(rowNumbers()).toEqual(['0', '1', '2']);
    await expectSaved([5, 1, 2], 0);
});

it('SEがある公演への一括追加は末尾の番号で続け、SEを0番に保つ', async () => {
    await openImport('IMPACT', withSe);
    expect(previewRows()).toEqual(['3.IMPACT']);
    fireEvent.click(confirmButton());
    expect(rowNumbers()).toEqual(['0', '1', '2', '3']);
    await expectSaved([5, 1, 2, 3], 0);
});

it('空の公演へ冒頭SEから貼り付けると0番として読み取る', async () => {
    await openImport('SE OPENING\n1. Touch off', []);
    expect(previewRows()).toEqual(['0.SE OPENING', '1.Touch off']);
    fireEvent.click(confirmButton());
    expect(rowNumbers()).toEqual(['0', '1']);
    await expectSaved([5, 1], 0);
});

it('手動で追加してもSEを0番に保つ', async () => {
    await openEditor(withSe);
    search('IMPACT');
    clickResult('IMPACT');
    expect(screen.getByText('「IMPACT」を追加しました（#3）')).toBeInTheDocument();
    await expectSaved([5, 1, 2, 3], 0);
});

it('0番の行を差し替えると、差し替えた曲が0番を引き継ぐ', async () => {
    await openEditor(withSe);
    fireEvent.click(screen.getAllByTitle('この曲を差し替える')[0]);
    expect(screen.getByText(/to replace #0/)).toBeInTheDocument();
    search('IMPACT');
    clickResult('IMPACT');
    await expectSaved([3, 1, 2], 0);
});

it('途中の曲を削除しても0番を保ち、SEを削除すると1番から始める', async () => {
    await openEditor(withSe);
    fireEvent.click(screen.getAllByTitle('削除')[1]);
    expect(rowNumbers()).toEqual(['0', '1']);
    fireEvent.click(screen.getAllByTitle('削除')[0]);
    expect(rowNumbers()).toEqual(['1']);
    await expectSaved([2], 1);
});

it('SEを先頭から動かすと1番から始め、先頭へ戻すと0番に戻る', async () => {
    await openEditor(withSe);
    fireEvent.click(screen.getByRole('button', { name: '3曲' }));
    fireEvent.click(screen.getAllByTitle('下に移動')[0]);
    expect(rowNumbers()).toEqual(['1', '2', '3']);
    fireEvent.click(screen.getAllByTitle('上に移動')[1]);
    expect(rowNumbers()).toEqual(['0', '1', '2']);
    await expectSaved([5, 1, 2], 0);
});

import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import BulkImportModal from '../Admin/BulkImportModal';

it('keeps the zero in 0 choir and appends a song without replacing matched rows', () => {
    render(<BulkImportModal
        initialText={'０ choir\n02. Touch off'}
        allSongs={[
            { id: 1, title: '0 choir' },
            { id: 2, title: 'Touch off' },
            { id: 3, title: 'THEORY' }
        ]}
        onClose={() => {}}
        onImport={() => {}}
    />);

    fireEvent.click(screen.getByRole('button', { name: /解析して次へ/ }));
    expect(screen.getByText('2/2 曲マッチ済み')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '曲を追加' }));
    fireEvent.change(screen.getByPlaceholderText('追加する曲を検索...'), { target: { value: 'THEORY' } });
    fireEvent.click(screen.getByRole('button', { name: /THEORY/ }));
    expect(screen.getByText('3/3 曲マッチ済み')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /最終確認へ/ }));
    expect(screen.getByText('0 choir')).toBeInTheDocument();
    expect(screen.getByText('Touch off')).toBeInTheDocument();
    expect(screen.getByText('THEORY')).toBeInTheDocument();
});
it.each(['SE', '０． SE'])('passes opening %s as position zero and starts tracks at one', (opening) => {
    const onImport = vi.fn();
    render(<BulkImportModal
        initialText={opening + '\n1. Touch off'}
        initialLiveId={7}
        allSongs={[{ id: 1, title: 'Touch off' }]}
        onClose={() => {}}
        onImport={onImport}
    />);

    fireEvent.click(screen.getByRole('button', { name: /解析して次へ/ }));
    fireEvent.click(screen.getByRole('button', { name: /最終確認へ/ }));
    fireEvent.click(screen.getByRole('button', { name: /セットリストを確定/ }));

    expect(onImport).toHaveBeenCalledWith(7, [
        { songId: null, title: 'SE', position: 0 },
        { songId: 1, title: 'Touch off', position: 1 }
    ]);
});

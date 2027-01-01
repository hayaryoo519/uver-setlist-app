import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LiveDetail from '../LiveDetail';

const mocks = vi.hoisted(() => ({ live: {} as any }));
vi.mock('../../hooks/queries/useLives', () => ({ useLiveDetail: () => ({ data: mocks.live, isLoading: false }) }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: null }) }));
vi.mock('../../hooks/useAttendance', () => ({ useAttendance: () => ({ isAttended: () => false, addLive: vi.fn(), removeLive: vi.fn(), loading: false }) }));
vi.mock('../../components/SEO', () => ({ default: () => null }));
vi.mock('../../components/CorrectionModal', () => ({ default: () => null }));
vi.mock('../../components/Spotify/SpotifyPlaylistButton', () => ({ default: () => null }));
vi.mock('../../components/Youtube/YoutubePlaylistButton', () => ({ default: () => null }));

beforeEach(() => {
    mocks.live = { id: 42, tour_name: 'Fixture Tour', title: null, date: '2026-10-01', venue: 'Fixture Hall', type: 'ONEMAN', special_note: null, tags: [], setlist: [] };
});

/** 表示された各行を「番号欄|曲名」の形で返す。 */
const renderRows = (positions: Array<number | null | undefined>) => {
    mocks.live.setlist = positions.map((position, index) => ({ id: index + 1, title: `Song${index + 1}`, position }));
    render(<MemoryRouter initialEntries={['/live/42']}><Routes><Route path="/live/:id" element={<LiveDetail />} /></Routes></MemoryRouter>);
    return screen.getAllByRole('link', { name: /^Song\d+$/ }).map(link => {
        const row = link.parentElement!.parentElement!;
        return `${row.firstElementChild!.textContent}|${link.textContent}`;
    });
};

describe('ライブ詳細の曲順表示', () => {
    it('曲順0はSEと表示し、次の曲を01から始める', () => {
        expect(renderRows([0, 1, 2])).toEqual(['SE|Song1', '01|Song2', '02|Song3']);
        expect(screen.getByText('3 TRACKS')).toBeInTheDocument();
    });

    it.each(['FESTIVAL', 'ONEMAN'])('曲順0がない公演（%s）はSEも空欄も出さず01から始める', type => {
        mocks.live.type = type;
        expect(renderRows([1, 2, 3, 4, 5])).toEqual(['01|Song1', '02|Song2', '03|Song3', '04|Song4', '05|Song5']);
        expect(screen.queryByText('SE', { exact: true })).not.toBeInTheDocument();
    });

    it('曲順が欠けた曲は従来どおり並び順で補い、SEにしない', () => {
        expect(renderRows([undefined, null, 3])).toEqual(['01|Song1', '02|Song2', '03|Song3']);
        expect(screen.queryByText('SE', { exact: true })).not.toBeInTheDocument();
    });
});

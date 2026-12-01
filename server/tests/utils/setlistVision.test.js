const { readSetlistText, readSetlistFromPostImages, SETLIST_VISION_PROMPT } = require('../../utils/setlistVision');

function fakeClient(content) {
    const create = jest.fn().mockResolvedValue({ choices: [{ message: { content } }] });
    return { create, createClient: async () => ({ chat: { completions: { create } } }) };
}

describe('setlistVision', () => {
    it('管理画面OCRは従来のプロンプトと画像1枚で生テキストを返すこと', async () => {
        const { create, createClient } = fakeClient('CORE PRIDE\nIMPACT');

        const text = await readSetlistText({ mimeType: 'image/png', base64: 'AAAA' }, { createClient });

        expect(text).toBe('CORE PRIDE\nIMPACT');
        const [{ messages }] = create.mock.calls[0];
        expect(messages[0].content).toEqual([
            { type: 'text', text: SETLIST_VISION_PROMPT },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ]);
    });

    it('X投稿画像は順序どおりに送り、JSONの曲名を演奏順で返すこと', async () => {
        const { create, createClient } = fakeClient(JSON.stringify({
            is_setlist: true,
            songs: [' CORE PRIDE ', 'IMPACT', '', 42, '7th Trigger'],
        }));

        const result = await readSetlistFromPostImages(
            [{ mimeType: 'image/jpeg', base64: 'ONE' }, { mimeType: 'image/png', base64: 'TWO' }],
            '会場: 大阪城ホール',
            { createClient }
        );

        expect(result).toEqual({ is_setlist: true, songs: ['CORE PRIDE', 'IMPACT', '7th Trigger'] });
        const [{ messages, response_format }] = create.mock.calls[0];
        expect(response_format).toEqual({ type: 'json_object' });
        expect(messages[0].content[0].text).toContain('会場: 大阪城ホール');
        expect(messages[0].content.slice(1).map((part) => part.image_url.url)).toEqual([
            'data:image/jpeg;base64,ONE',
            'data:image/png;base64,TWO',
        ]);
    });

    it('is_setlist が真偽値の true でなければセトリ扱いしないこと', async () => {
        const { createClient } = fakeClient(JSON.stringify({ is_setlist: 'true', songs: ['CORE PRIDE'] }));
        await expect(readSetlistFromPostImages([{ mimeType: 'image/jpeg', base64: 'A' }], '', { createClient }))
            .resolves.toEqual({ is_setlist: false, songs: ['CORE PRIDE'] });
    });

    it('JSONでない応答は例外にすること（呼び出し側で読み取り失敗として扱う）', async () => {
        const { createClient } = fakeClient('not json');
        await expect(readSetlistFromPostImages([{ mimeType: 'image/jpeg', base64: 'A' }], '', { createClient })).rejects.toThrow();
    });
});

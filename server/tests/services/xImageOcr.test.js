const xImageOcr = require('../../services/xImageOcr');

const IMAGE_URL = 'https://pbs.twimg.com/media/FixtureSetlist1.jpg';
const IMAGE_URL_2 = 'https://pbs.twimg.com/media/FixtureSetlist2.png';

// 署名だけ正しい架空の画像バイト列（実画像は使わない）
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 2)]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(60, 3)]);

function makeResponse(bytes, { status = 200, contentType = 'image/jpeg', contentLength } = {}) {
    const headers = new Headers({ 'content-type': contentType });
    if (contentLength !== undefined) headers.set('content-length', String(contentLength));
    return new Response(bytes, { status, headers });
}

describe('xImageOcr', () => {
    describe('isAllowedImageUrl', () => {
        it.each([
            IMAGE_URL,
            'https://pbs.twimg.com/media/Abc_123.jpg?format=jpg&name=large',
        ])('Xの画像CDNの写真URLを許可すること: %s', (url) => {
            expect(xImageOcr.isAllowedImageUrl(url)).toBe(true);
        });

        it.each([
            ['http', 'http://pbs.twimg.com/media/a.jpg'],
            ['別ホスト', 'https://example.com/media/a.jpg'],
            ['サブドメイン偽装', 'https://pbs.twimg.com.example.com/media/a.jpg'],
            ['ポート指定', 'https://pbs.twimg.com:8443/media/a.jpg'],
            ['認証情報付き', 'https://user:pass@pbs.twimg.com/media/a.jpg'],
            ['動画サムネイル', 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg'],
            ['プロフィール画像', 'https://pbs.twimg.com/profile_images/1/a.jpg'],
            ['動画', 'https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4'],
            ['不正な文字列', 'not a url'],
            ['非文字列', null],
        ])('%s は拒否すること', (_label, url) => {
            expect(xImageOcr.isAllowedImageUrl(url)).toBe(false);
        });
    });

    describe('selectImageUrls', () => {
        it('許可したURLだけを順序を保って重複なく最大4枚返すこと', () => {
            const urls = [
                'https://example.com/media/x.jpg',
                IMAGE_URL,
                IMAGE_URL,
                IMAGE_URL_2,
                'https://pbs.twimg.com/media/3.jpg',
                'https://pbs.twimg.com/media/4.jpg',
                'https://pbs.twimg.com/media/5.jpg',
            ];
            expect(xImageOcr.selectImageUrls(urls)).toEqual([
                IMAGE_URL,
                IMAGE_URL_2,
                'https://pbs.twimg.com/media/3.jpg',
                'https://pbs.twimg.com/media/4.jpg',
            ]);
        });

        it('配列以外は空配列を返すこと', () => {
            expect(xImageOcr.selectImageUrls(undefined)).toEqual([]);
        });
    });

    describe('fetchImage', () => {
        it('許可した画像をリダイレクトなしで取得しbase64で返すこと', async () => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(JPEG_BYTES));

            const image = await xImageOcr.fetchImage(IMAGE_URL, { fetchImpl });

            expect(image).toEqual({ mimeType: 'image/jpeg', base64: JPEG_BYTES.toString('base64') });
            expect(fetchImpl).toHaveBeenCalledWith(IMAGE_URL, expect.objectContaining({ redirect: 'error', method: 'GET' }));
        });

        it.each([
            ['image/png', PNG_BYTES],
            ['image/webp', WEBP_BYTES],
        ])('%s も取得できること', async (contentType, bytes) => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(bytes, { contentType }));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl })).resolves.toMatchObject({ mimeType: contentType });
        });

        it('許可していないホストには接続しないこと', async () => {
            const fetchImpl = jest.fn();
            await expect(xImageOcr.fetchImage('https://example.com/media/a.jpg', { fetchImpl }))
                .rejects.toMatchObject({ reason: 'disallowed_url' });
            expect(fetchImpl).not.toHaveBeenCalled();
        });

        it.each([
            ['HTML', 'text/html; charset=utf-8'],
            ['GIF', 'image/gif'],
            ['SVG', 'image/svg+xml'],
            ['未指定', ''],
        ])('画像以外・許可外のMIME(%s)を拒否すること', async (_label, contentType) => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(JPEG_BYTES, { contentType }));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl })).rejects.toMatchObject({ reason: 'mime' });
        });

        it('Content-Typeと実データの形式が一致しなければ拒否すること', async () => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(Buffer.from('<html>error page</html>'), { contentType: 'image/jpeg' }));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl })).rejects.toMatchObject({ reason: 'signature' });
        });

        it('Content-Lengthが上限を超えれば本文を読まずに拒否すること', async () => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(JPEG_BYTES, { contentLength: 10 * 1024 * 1024 }));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl })).rejects.toMatchObject({ reason: 'too_large' });
        });

        it('Content-Lengthがなくても読み込み中に上限を超えれば中断すること', async () => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(JPEG_BYTES));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl, maxBytes: 16 })).rejects.toMatchObject({ reason: 'too_large' });
        });

        it('HTTPエラーは取得失敗として扱うこと', async () => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(JPEG_BYTES, { status: 404 }));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl })).rejects.toMatchObject({ reason: 'http_status' });
        });

        it('リダイレクトやネットワーク失敗は取得失敗として扱うこと', async () => {
            const fetchImpl = jest.fn().mockRejectedValue(new TypeError('fetch failed: redirect mode is set to error'));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl })).rejects.toMatchObject({ reason: 'network' });
        });

        it('応答が遅い場合はタイムアウトで中断すること', async () => {
            const fetchImpl = jest.fn((_url, { signal }) => new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted')));
            }));
            await expect(xImageOcr.fetchImage(IMAGE_URL, { fetchImpl, timeoutMs: 20 })).rejects.toMatchObject({ reason: 'timeout' });
        });
    });

    describe('extractSetlistFromImages', () => {
        const fetchByUrl = (map) => jest.fn((url) => Promise.resolve(map[url]()));

        it('複数画像を投稿内の順序でVisionへ渡し、曲順をそのまま返すこと', async () => {
            const fetchImpl = fetchByUrl({
                [IMAGE_URL]: () => makeResponse(JPEG_BYTES),
                [IMAGE_URL_2]: () => makeResponse(PNG_BYTES, { contentType: 'image/png' }),
            });
            const readImages = jest.fn().mockResolvedValue({ is_setlist: true, songs: ['CORE PRIDE', 'IMPACT'] });

            const result = await xImageOcr.extractSetlistFromImages([IMAGE_URL, IMAGE_URL_2], '対象公演', { fetchImpl, readImages });

            expect(result).toEqual({ status: 'ok', is_setlist: true, songs: ['CORE PRIDE', 'IMPACT'], imageUrls: [IMAGE_URL, IMAGE_URL_2] });
            expect(readImages).toHaveBeenCalledWith(
                [
                    { mimeType: 'image/jpeg', base64: JPEG_BYTES.toString('base64') },
                    { mimeType: 'image/png', base64: PNG_BYTES.toString('base64') },
                ],
                '対象公演'
            );
        });

        it('許可した画像がなければ取得もVisionも行わないこと', async () => {
            const fetchImpl = jest.fn();
            const readImages = jest.fn();
            await expect(xImageOcr.extractSetlistFromImages(['https://example.com/media/a.jpg'], '', { fetchImpl, readImages }))
                .resolves.toEqual({ status: 'no_images' });
            expect(fetchImpl).not.toHaveBeenCalled();
            expect(readImages).not.toHaveBeenCalled();
        });

        it('1枚でも取得に失敗したら曲順が欠けるためVisionへ送らないこと', async () => {
            const fetchImpl = fetchByUrl({
                [IMAGE_URL]: () => makeResponse(JPEG_BYTES),
                [IMAGE_URL_2]: () => makeResponse(JPEG_BYTES, { status: 500 }),
            });
            const readImages = jest.fn();

            await expect(xImageOcr.extractSetlistFromImages([IMAGE_URL, IMAGE_URL_2], '', { fetchImpl, readImages }))
                .resolves.toEqual({ status: 'fetch_failed', reason: 'http_status' });
            expect(readImages).not.toHaveBeenCalled();
        });

        it('Visionの失敗は例外にせず ocr_failed を返すこと', async () => {
            const fetchImpl = jest.fn().mockResolvedValue(makeResponse(JPEG_BYTES));
            const readImages = jest.fn().mockRejectedValue(new Error('Bearer fixture-secret'));

            const result = await xImageOcr.extractSetlistFromImages([IMAGE_URL], '', { fetchImpl, readImages });

            expect(result).toEqual({ status: 'ocr_failed' });
            expect(JSON.stringify(result)).not.toContain('fixture-secret');
        });
    });
});

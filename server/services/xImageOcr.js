/**
 * 公式X投稿の添付画像からセットリストを読み取る
 *
 * - 取得先は X の画像CDN（https://pbs.twimg.com/media/...）だけに限定し、リダイレクトも追わない
 * - 画像MIME・サイズ・タイムアウトを検証し、1枚でも取得できなければ曲順が欠けるため読み取りをやめる
 * - URL・画像・読み取り結果はログへ出さない（呼び出し側も固定文言で記録する）
 */

const { readSetlistFromPostImages } = require('../utils/setlistVision');

const ALLOWED_IMAGE_HOST = 'pbs.twimg.com';
const ALLOWED_IMAGE_PATH_PREFIX = '/media/';
// X の1投稿あたりの画像上限
const MAX_IMAGES_PER_POST = 4;
// 管理画面アップロードと同じ 5MB 上限
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10 * 1000;

// OpenAI Vision が受け付ける静止画形式に限定する（GIF はアニメーションの可能性があるため除外）
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

class ImageFetchError extends Error {
    constructor(reason) {
        super(`image fetch failed: ${reason}`);
        this.name = 'ImageFetchError';
        this.reason = reason;
    }
}

/**
 * 取得を許可する画像URLか
 */
function isAllowedImageUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) return false;
    let url;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    return url.protocol === 'https:'
        && url.hostname === ALLOWED_IMAGE_HOST
        && url.port === ''
        && url.username === ''
        && url.password === ''
        && url.pathname.startsWith(ALLOWED_IMAGE_PATH_PREFIX)
        && !url.pathname.includes('..');
}

/**
 * 実際のバイト列が宣言された画像形式か（Content-Type 偽装・HTML エラーページ対策）
 */
function matchesImageSignature(buffer, mimeType) {
    if (!buffer || buffer.length < 12) return false;
    switch (mimeType) {
        case 'image/jpeg':
            return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        case 'image/png':
            return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        case 'image/webp':
            return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
        default:
            return false;
    }
}

/**
 * レスポンス本文を上限付きで読み込む
 */
async function readLimitedBody(response, maxBytes) {
    if (!response.body || typeof response.body.getReader !== 'function') {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > maxBytes) throw new ImageFetchError('too_large');
        return buffer;
    }

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ImageFetchError('too_large');
        }
        chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
}

/**
 * 許可した画像を1枚取得する
 *
 * @returns {Promise<{mimeType: string, base64: string}>}
 * @throws {ImageFetchError}
 */
async function fetchImage(url, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_IMAGE_BYTES } = {}) {
    if (!isAllowedImageUrl(url)) throw new ImageFetchError('disallowed_url');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        let response;
        try {
            response = await fetchImpl(url, {
                method: 'GET',
                redirect: 'error',
                signal: controller.signal,
                headers: { Accept: 'image/jpeg,image/png,image/webp' },
            });
        } catch {
            throw new ImageFetchError(controller.signal.aborted ? 'timeout' : 'network');
        }

        if (!response.ok) throw new ImageFetchError('http_status');

        const mimeType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_MIME_TYPES.has(mimeType)) throw new ImageFetchError('mime');

        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new ImageFetchError('too_large');

        let buffer;
        try {
            buffer = await readLimitedBody(response, maxBytes);
        } catch (err) {
            if (err instanceof ImageFetchError) throw err;
            throw new ImageFetchError(controller.signal.aborted ? 'timeout' : 'network');
        }

        if (!matchesImageSignature(buffer, mimeType)) throw new ImageFetchError('signature');
        return { mimeType, base64: buffer.toString('base64') };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 投稿の画像URLのうち取得を許可するものだけを、投稿内の順序を保って返す
 */
function selectImageUrls(imageUrls) {
    if (!Array.isArray(imageUrls)) return [];
    return [...new Set(imageUrls)].filter(isAllowedImageUrl).slice(0, MAX_IMAGES_PER_POST);
}

/**
 * 投稿画像を取得して Vision で読み取る
 *
 * @returns {Promise<{status: 'ok', is_setlist: boolean, songs: string[], imageUrls: string[]}
 *   | {status: 'no_images'|'fetch_failed'|'ocr_failed', reason?: string}>}
 */
async function extractSetlistFromImages(imageUrls, liveContext = '', options = {}) {
    const targets = selectImageUrls(imageUrls);
    if (targets.length === 0) return { status: 'no_images' };

    const images = [];
    for (const url of targets) {
        try {
            images.push(await fetchImage(url, options));
        } catch (err) {
            return { status: 'fetch_failed', reason: err instanceof ImageFetchError ? err.reason : 'unknown' };
        }
    }

    try {
        const readImages = options.readImages || readSetlistFromPostImages;
        const result = await readImages(images, liveContext);
        return { status: 'ok', is_setlist: Boolean(result.is_setlist), songs: result.songs || [], imageUrls: targets };
    } catch {
        return { status: 'ocr_failed' };
    }
}

module.exports = {
    isAllowedImageUrl,
    matchesImageSignature,
    fetchImage,
    selectImageUrls,
    extractSetlistFromImages,
    ImageFetchError,
    MAX_IMAGE_BYTES,
    MAX_IMAGES_PER_POST,
    ALLOWED_MIME_TYPES,
};

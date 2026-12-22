/**
 * セットリスト画像の Vision 読み取り（管理画面の画像アップロードと X 画像収集で共通）
 *
 * 画像そのものや読み取り結果はログへ出さない。呼び出し側も固定文言だけを記録すること。
 */

const VISION_MODEL = 'gpt-4o-mini';

// 既存の管理画面 OCR と同じ抽出ルール
const SETLIST_VISION_PROMPT = `この画像はライブのセットリストです。

必ず上から順番に曲名を抽出してください。
複数列の場合も、左上から右下へ順番に並べ替えてください。

以下は除外してください：
・エンドロール曲
・BGM
・スタッフ情報
・注意書き
・時刻
・番号（M1, 01など）

出力ルール：
・曲名のみを1行ずつ出力
・通常の曲順番号は不要
・セットリスト冒頭に SE の記載があれば、0番の項目として先頭に残す。曲名の記載がなければ SE、記載があれば SE: 曲名 の形式で出力する。画像にない SE は補わない
・説明文は不要`;

async function createOpenAIClient() {
    const OpenAI = (await import('openai')).default;
    return new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
}

function toImageContent(images) {
    return images.map(({ mimeType, base64 }) => ({
        type: 'image_url',
        image_url: { url: `data:${mimeType};base64,${base64}` },
    }));
}

/**
 * 画像1枚から曲名を1行ずつ読み取った生テキストを返す（管理画面アップロード用）
 */
async function readSetlistText({ mimeType, base64 }, { createClient = createOpenAIClient } = {}) {
    const openai = await createClient();
    const response = await openai.chat.completions.create({
        model: VISION_MODEL,
        messages: [
            {
                role: 'user',
                content: [{ type: 'text', text: SETLIST_VISION_PROMPT }, ...toImageContent([{ mimeType, base64 }])],
            },
        ],
        max_tokens: 1500,
    });
    return response.choices[0].message.content;
}

/**
 * X 投稿の添付画像（複数可）からセットリストかを判定し、曲名を演奏順に返す
 *
 * @param {Array<{mimeType: string, base64: string}>} images 投稿内の順序どおりの画像
 * @param {string} liveContext 対象公演の説明（collector.buildLiveContext の戻り値）
 * @returns {Promise<{is_setlist: boolean, songs: string[]}>}
 */
async function readSetlistFromPostImages(images, liveContext = '', { createClient = createOpenAIClient } = {}) {
    const prompt = `${SETLIST_VISION_PROMPT}

補足：
・画像はX投稿に添付された順に並んでいます。複数枚にまたがる場合は1枚目から順に続けてください。
・セットリスト（実際に演奏された曲の一覧）でない画像（告知・ポスター・グッズ・写真・音楽配信サービスのプレイリスト画面など）の場合は is_setlist を false にしてください。
${liveContext}
出力形式（JSONのみ）:
{ "is_setlist": boolean, "songs": ["曲名1", "曲名2", ...] }`;

    const openai = await createClient();
    const response = await openai.chat.completions.create({
        model: VISION_MODEL,
        messages: [
            {
                role: 'user',
                content: [{ type: 'text', text: prompt }, ...toImageContent(images)],
            },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
        max_tokens: 1500,
    });

    const parsed = JSON.parse(response.choices[0].message.content);
    const songs = Array.isArray(parsed.songs)
        ? parsed.songs.filter((song) => typeof song === 'string').map((song) => song.trim()).filter(Boolean)
        : [];
    return { is_setlist: parsed.is_setlist === true, songs };
}

function openingSe(text) {
    return text?.trimStart().split('\n')[0].trim().match(/^(?:[0０](?:[.．]\s*|\s+))?(SE(?:\s|[:：]|$).*)$/i)?.[1];
}

module.exports = {
    openingSe,
    SETLIST_VISION_PROMPT,
    readSetlistText,
    readSetlistFromPostImages,
};

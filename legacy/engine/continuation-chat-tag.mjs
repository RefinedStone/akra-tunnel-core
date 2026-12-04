// A chat tag names the conversation a tunnel tool call came from: the first 12 hex digits of the
// audit fingerprint of `_meta["openai/session"]` (an anonymized conversation ID).
// Tool results carry no tag: ChatGPT stores app tool results with an empty text (2026-11-21).
export const CHAT_TAG_PATTERN = /^[0-9a-f]{12}$/;
export function chatTagOf(fingerprint) {
    const match = /^hmac-sha256:([0-9a-f]{12})[0-9a-f]{52}$/.exec(fingerprint ?? "");
    return match?.[1];
}

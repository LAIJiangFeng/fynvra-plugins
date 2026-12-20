// 飞书连接器的视图类型；不含 App Secret 明文。
// 插件的启用和停用由 Fynvra 的插件卡片负责，这里没有开关。
export const CHAT_TYPE_TEXT = { group: '群聊', p2p: '私聊' };
/** 没有群名时的显示：「群聊 · 短 id」 */
export function chatFallbackTitle(type, chatId) {
    return `${CHAT_TYPE_TEXT[type]} · ${chatId.slice(-6)}`;
}
/** App Secret 只给首尾各两位 */
export function maskSecret(secret) {
    return secret.length < 8 ? '…' : `${secret.slice(0, 2)}…${secret.slice(-2)}`;
}

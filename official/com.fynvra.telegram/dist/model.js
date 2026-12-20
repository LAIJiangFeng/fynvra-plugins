// Telegram 连接器的视图类型；不含 token 明文。
// 插件的启用和停用由 Fynvra 的插件卡片负责。
/** token 只给首尾几位：`123456:AB…yz`。 */
export function maskTelegramToken(token) {
    const colon = token.indexOf(':');
    if (colon < 0 || token.length - colon < 6)
        return '…';
    return `${token.slice(0, colon + 3)}…${token.slice(-2)}`;
}

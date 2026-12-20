// Telegram 连接器的视图类型；不含 token 明文。
// 插件的启用和停用由 Fynvra 的插件卡片负责。

/** 连接状态：没有 token / 连接中 / 已连接 / 网络错误 / token 无效 / 同一 token 另有实例在轮询 / 其他 API 错误 */
export type TelegramConnection =
  | 'no-token'
  | 'connecting'
  | 'connected'
  | 'network-error'
  | 'unauthorized'
  | 'conflict'
  | 'api-error';

export interface TelegramStateView {
  connection: TelegramConnection;
  /** token 的掩码（如 `123456:AB…yz`）；没有 token 时缺省 */
  tokenMasked?: string;
  bot?: { id: number; username: string; canReadAll?: boolean };
}

/** token 只给首尾几位：`123456:AB…yz`。 */
export function maskTelegramToken(token: string): string {
  const colon = token.indexOf(':');
  if (colon < 0 || token.length - colon < 6) return '…';
  return `${token.slice(0, colon + 3)}…${token.slice(-2)}`;
}

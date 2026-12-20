// 飞书连接器的视图类型；不含 App Secret 明文。
// 插件的启用和停用由 Fynvra 的插件卡片负责，这里没有开关。

/**
 * 连接状态：没填凭证 / 连接中 / 已连接 / 连不上飞书 / App ID 或 App Secret 不对 /
 * 应用还没发布（或没开机器人能力）/ 其他接口错误
 */
export type FeishuConnection =
  | 'no-credentials'
  | 'connecting'
  | 'connected'
  | 'network-error'
  | 'unauthorized'
  | 'not-ready'
  | 'api-error';

/** 会话类型：群聊或私聊 */
export type FeishuChatType = 'group' | 'p2p';

export const CHAT_TYPE_TEXT: Record<FeishuChatType, string> = { group: '群聊', p2p: '私聊' };

/** 没有群名时的显示：「群聊 · 短 id」 */
export function chatFallbackTitle(type: FeishuChatType, chatId: string): string {
  return `${CHAT_TYPE_TEXT[type]} · ${chatId.slice(-6)}`;
}

export interface FeishuStateView {
  connection: FeishuConnection;
  /** 最近一次连接失败的说明（已去掉密钥） */
  connectionError?: string;
  appId?: string;
  /** App Secret 的掩码（如 `ab…yz`）；没有时缺省 */
  secretMasked?: string;
  bot?: { openId: string; name: string };
}

/** App Secret 只给首尾各两位 */
export function maskSecret(secret: string): string {
  return secret.length < 8 ? '…' : `${secret.slice(0, 2)}…${secret.slice(-2)}`;
}

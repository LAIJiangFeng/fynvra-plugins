// 设置页：只留「连接」一节，把服务状态生成 UI 描述 v1（纯函数），并把用户操作（ui.action）分派给服务。
// 按 Fynvra 渲染器的规则排版：field 后紧跟的 text 是说明，紧跟的按钮并入同一行。
// 插件的启用和停用在 Fynvra 的插件卡片上，这里不放开关。
import type { TelegramConnection, TelegramStateView } from './model.js';
import type { ActionResult, TelegramService } from './service.js';
import type { PluginUi, UiNode } from './types/appPluginUi.js';
import { asRecord } from './util.js';

export const ACTIONS = {
  saveToken: 'token.save',
  clearToken: 'token.clear',
} as const;

export const CONNECTION_TEXT: Record<TelegramConnection, string> = {
  'no-token': '未配置',
  connecting: '连接中…',
  connected: '已连接',
  'network-error': '网络错误，正在重试',
  unauthorized: 'token 无效，请重新填写',
  conflict: '另有实例在轮询，请关掉另一处',
  'api-error': 'Telegram 接口出错，正在重试',
};

const PRIVACY_WARNING = '隐私模式开着：机器人只收到 @ 它的消息。到 @BotFather 关闭后，把机器人移出群再拉回来';
const NETWORK_HINT = '连不上 Telegram：检查 VPN 或「设置 → 通用 → 网络代理」';
const SETUP_GUIDE =
  '接入步骤：在 Telegram 找 @BotFather 发送 /newbot 创建机器人，把拿到的 token 填到上方保存；群聊需在 @BotFather 发 /setprivacy 关闭隐私模式（修改后把机器人移出群再重新拉进来）或将机器人设为群管理员。';
const ALLOW_HINT = '群和私聊要先在 Fynvra 左侧栏 Bot → 小助理 →「群」里允许，才会处理。';

/** 生成整份设置页 */
export function buildSettingsUi(state: TelegramStateView): PluginUi {
  const connection: UiNode[] = [
    {
      type: 'keyValue',
      items: [
        { label: '状态', value: CONNECTION_TEXT[state.connection] },
        ...(state.bot ? [{ label: '机器人', value: `@${state.bot.username}` }] : []),
        ...(typeof state.bot?.canReadAll === 'boolean'
          ? [{ label: '隐私模式', value: state.bot.canReadAll ? '关闭' : '开启' }]
          : []),
      ],
    },
  ];
  if (state.bot?.canReadAll === false) {
    connection.push({ type: 'text', text: PRIVACY_WARNING, tone: 'warning' });
  }
  if (state.connection === 'network-error') {
    connection.push({ type: 'text', text: NETWORK_HINT, tone: 'error' });
  }
  // 没有 action：输入只是草稿，点「保存」时随按钮一起发出
  connection.push(
    {
      type: 'field',
      id: 'token',
      label: 'Bot Token',
      kind: 'password',
      placeholder: '粘贴 @BotFather 给的 token',
    },
    {
      type: 'text',
      text: state.tokenMasked ? `已设置：${state.tokenMasked}` : '还没设置',
      tone: 'muted',
    },
    { type: 'button', label: '保存', action: ACTIONS.saveToken }
  );
  if (state.tokenMasked) {
    connection.push({
      type: 'button',
      label: '清除',
      action: ACTIONS.clearToken,
      tone: 'destructive',
      confirm: '清除后机器人停止轮询，消息不再处理。确定清除 token？',
    });
  }
  connection.push(
    { type: 'text', text: SETUP_GUIDE, tone: 'muted' },
    { type: 'text', text: ALLOW_HINT, tone: 'muted' }
  );

  return {
    children: [{ type: 'section', title: '连接', children: connection }],
  };
}

/** 处理宿主送来的 ui.action（入参未收窄）；未知操作返回错误 */
export async function handleUiAction(service: TelegramService, raw: unknown): Promise<ActionResult> {
  const record = asRecord(raw);
  const action = record?.action;
  const values = asRecord(record?.values) ?? {};
  switch (action) {
    case ACTIONS.saveToken: {
      const token = values.token;
      if (typeof token !== 'string' || token.trim() === '') return { ok: false, error: '请填写 Bot Token' };
      return service.setToken(token.trim());
    }
    case ACTIONS.clearToken:
      return service.setToken(null);
    default:
      return { ok: false, error: `未知操作：${String(action)}` };
  }
}

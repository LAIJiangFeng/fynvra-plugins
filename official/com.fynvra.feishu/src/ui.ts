// 设置页：把服务状态生成 UI 描述 v1（纯函数），并把用户操作（ui.action）分派给服务。
// 按 Fynvra 渲染器的规则排版：field 后紧跟的 text 是说明，紧跟的按钮并入同一行。
// 插件的启用和停用在 Fynvra 的插件卡片上，这里不放开关。
import type { FeishuConnection, FeishuStateView } from './model.js';
import type { ActionResult, FeishuService } from './service.js';
import type { PluginUi, UiNode } from './types/appPluginUi.js';
import { asRecord } from './util.js';

export const ACTIONS = {
  saveCredentials: 'credentials.save',
  clearCredentials: 'credentials.clear',
} as const;

const CONNECTION_TEXT: Record<FeishuConnection, string> = {
  'no-credentials': '未配置',
  connecting: '连接中…',
  connected: '已连接',
  'network-error': '连不上飞书，正在重试',
  unauthorized: 'App ID 或 App Secret 不对',
  'not-ready': '应用还没发布，或没开启机器人能力',
  'api-error': '飞书接口出错，正在重试',
};

const NETWORK_HINT = '检查网络，或「设置 → 通用 → 网络代理」';

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** 生成整份设置页 */
export function buildSettingsUi(state: FeishuStateView): PluginUi {
  const connection: UiNode[] = [
    {
      type: 'keyValue',
      items: [
        { label: '状态', value: CONNECTION_TEXT[state.connection] },
        ...(state.bot
          ? [{ label: '机器人', value: clip(state.bot.name || state.bot.openId, 200) }]
          : []),
      ],
    },
  ];
  if (state.connectionError && state.connection !== 'connected') {
    connection.push({ type: 'text', text: clip(state.connectionError, 500), tone: 'error' });
  }
  if (state.connection === 'network-error') {
    connection.push({ type: 'text', text: NETWORK_HINT, tone: 'error' });
  }
  // 没有 action：输入只是草稿，点「保存」时随按钮一起发出
  connection.push(
    {
      type: 'field',
      id: 'appId',
      label: 'App ID',
      kind: 'text',
      ...(state.appId ? { value: state.appId } : {}),
      placeholder: 'cli_ 开头，在飞书开放平台「凭证与基础信息」里',
    },
    {
      type: 'field',
      id: 'appSecret',
      label: 'App Secret',
      kind: 'password',
      placeholder: state.secretMasked ? '不改 Secret 可以留空' : '粘贴应用的 App Secret',
    },
    {
      type: 'text',
      text: state.secretMasked ? `已设置：${state.secretMasked}` : '还没设置',
      tone: 'muted',
    },
    { type: 'button', label: '保存', action: ACTIONS.saveCredentials }
  );
  if (state.secretMasked || state.appId) {
    connection.push({
      type: 'button',
      label: '清除',
      action: ACTIONS.clearCredentials,
      tone: 'destructive',
      confirm: '清除后机器人断开连接，飞书里的消息不再处理。确定清除 App ID 和 App Secret？',
    });
  }
  connection.push(
    { type: 'text', text: '需要的权限和事件见使用说明', tone: 'muted' },
    { type: 'text', text: '群和私聊要先在 Fynvra 左侧栏 Bot → 小助理 →「群」里允许，才会处理', tone: 'muted' }
  );

  return {
    children: [{ type: 'section', title: '连接', children: connection }],
  };
}

/** 处理宿主送来的 ui.action（入参未收窄）；未知操作返回错误 */
export async function handleUiAction(service: FeishuService, raw: unknown): Promise<ActionResult> {
  const record = asRecord(raw);
  const action = record?.action;
  const values = asRecord(record?.values) ?? {};
  switch (action) {
    case ACTIONS.saveCredentials: {
      const appId = typeof values.appId === 'string' ? values.appId.trim() : '';
      const appSecret = typeof values.appSecret === 'string' ? values.appSecret.trim() : '';
      if (!appId) return { ok: false, error: '请填写 App ID' };
      return service.setCredentials({ appId, appSecret: appSecret || null });
    }
    case ACTIONS.clearCredentials:
      return service.setCredentials(null);
    default:
      return { ok: false, error: `未知操作：${String(action)}` };
  }
}

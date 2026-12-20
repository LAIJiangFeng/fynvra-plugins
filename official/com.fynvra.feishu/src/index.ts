// 插件入口（清单 host.main → dist/index.js）：activate 组装飞书客户端、服务与设置页，deactivate 停止。
import * as lark from '@larksuiteoapi/node-sdk';
import { createFeishuApi, type FeishuApi, type FeishuSdk } from './feishuApi.js';
import { createFeishuService, type FeishuService, type FeishuServiceDeps } from './service.js';
import type { FynvraPluginApi, Unsubscribe } from './types/appPluginApi.js';
import { buildSettingsUi, handleUiAction } from './ui.js';
import { errorMessage } from './util.js';

/** 状态变化后合并多久再重新 render */
export const RENDER_THROTTLE_MS = 500;

export interface RunningPlugin {
  service: FeishuService;
  /** 立即重新 render 一次（测试用） */
  render(): Promise<void>;
  stop(): Promise<void>;
}

/** 组装并启动；飞书客户端可注入（测试用假的） */
export async function startPlugin(
  api: FynvraPluginApi,
  feishu: FeishuApi,
  options: Omit<FeishuServiceDeps, 'api' | 'feishu'> & { renderThrottleMs?: number } = {}
): Promise<RunningPlugin> {
  const service = createFeishuService({ api, feishu, ...options });
  const throttleMs = options.renderThrottleMs ?? RENDER_THROTTLE_MS;
  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const render = async () => {
    try {
      await api.ui.render(buildSettingsUi(service.getState()));
    } catch (error) {
      api.log('warn', `设置页渲染失败：${errorMessage(error)}`);
    }
  };
  const scheduleRender = () => {
    if (renderTimer || stopped) return;
    renderTimer = setTimeout(() => {
      renderTimer = undefined;
      void render();
    }, throttleMs);
  };

  const offs: Unsubscribe[] = [
    service.onChange(scheduleRender),
    api.handle('ui.action', async (args) => {
      const result = await handleUiAction(service, args);
      // 失败时也重画：恢复输入框状态
      scheduleRender();
      return result;
    }),
  ];

  // 先读数据，然后才建长连接（都在 service.start 里按顺序做）
  await service.start();
  await render();

  return {
    service,
    render,
    async stop() {
      stopped = true;
      clearTimeout(renderTimer);
      for (const off of offs) off();
      await service.stop();
    },
  };
}

let running: RunningPlugin | undefined;

export async function activate(api: FynvraPluginApi): Promise<void> {
  const feishu = createFeishuApi({
    sdk: lark as unknown as FeishuSdk,
    proxyEnv: () => api.net.proxyEnv(),
    log: (level, message) => api.log(level, message),
  });
  running = await startPlugin(api, feishu);
}

export async function deactivate(): Promise<void> {
  const current = running;
  running = undefined;
  await current?.stop();
}

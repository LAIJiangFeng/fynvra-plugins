// 插件数据：存进 api.storage（≤ 5 MB，原子写）。
// App Secret 不进 storage，放在 api.secrets 的 appSecret；App ID 不是密钥，存在 storage。
// 读取时忽略旧版残留字段，不报错；下次写入时只落盘连接器需要的字段。
import { APP_ID_PATTERN, APP_SECRET_PATTERN, isFeishuId } from './feishuApi.js';
import type { FynvraPluginApi } from './types/appPluginApi.js';
import { asRecord } from './util.js';

/** 记住机器人发过的消息 id（判断「回复机器人」用）的条数 */
export const MAX_BOT_MESSAGES = 500;
/** api.secrets 里存 App Secret 的键 */
export const SECRET_KEY = 'appSecret';

export interface FeishuData {
  appId?: string;
  /** 只在内存里；落盘时去掉 */
  appSecret?: string;
  bot?: { openId: string; name: string };
  /** 机器人发过的消息 id（新的在后） */
  botMessageIds: string[];
}

export function emptyFeishuData(): FeishuData {
  return {
    botMessageIds: [],
  };
}

/** 宽松收窄：只取连接器需要的字段，旧版字段直接忽略 */
export function parseFeishuData(raw: unknown): FeishuData {
  const r = asRecord(raw) ?? {};
  const data = emptyFeishuData();
  if (typeof r.appId === 'string' && APP_ID_PATTERN.test(r.appId)) data.appId = r.appId;
  const bot = asRecord(r.bot);
  if (bot && isFeishuId(bot.openId)) {
    data.bot = {
      openId: bot.openId,
      name: typeof bot.name === 'string' ? bot.name.slice(0, 128) : '',
    };
  }
  if (Array.isArray(r.botMessageIds)) {
    data.botMessageIds = r.botMessageIds.filter(isFeishuId).slice(-MAX_BOT_MESSAGES);
  }
  return data;
}

export interface FeishuStore {
  /** 没写过时为空数据；App Secret 从 secrets 取 */
  load(): Promise<FeishuData>;
  /** 串行写；写失败时 reject。App Secret 不写进 storage */
  save(data: FeishuData): Promise<void>;
}

export function createFeishuStore(api: Pick<FynvraPluginApi, 'storage' | 'secrets'>): FeishuStore {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    async load() {
      const data = parseFeishuData(await api.storage.read());
      const secret = await api.secrets.get(SECRET_KEY);
      if (typeof secret === 'string' && APP_SECRET_PATTERN.test(secret)) data.appSecret = secret;
      return data;
    },
    save(data) {
      // 先拍快照：排队期间内存里的数据还会变
      const { appSecret: _secret, ...rest } = data;
      const snapshot = structuredClone(rest);
      const run = tail.then(() => api.storage.write(snapshot));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

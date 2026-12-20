// 插件数据：存进 api.storage（≤ 5 MB，原子写）。
// token 不进 storage，放在 api.secrets 的 botToken；旧版 storage 字段在读取时忽略，下次写入不再保留。
import type { FynvraPluginApi } from './types/appPluginApi.js';
import { TELEGRAM_TOKEN_PATTERN } from './telegramApi.js';
import { asRecord } from './util.js';

/** api.secrets 里存 token 的键 */
export const TOKEN_SECRET_KEY = 'botToken';
/** 记住机器人发过的消息 id（判断「回复机器人」用）的条数上限 */
export const MAX_BOT_MESSAGES = 500;

export interface TelegramData {
  /** 只在内存里；落盘时去掉 */
  token?: string;
  bot?: { id: number; username: string; canReadAll?: boolean };
  pollOffset: number;
  /** 旧 telegram.json 已经处理过（迁移成功或没有旧数据） */
  legacyMigrated: boolean;
  /** 机器人发过的消息（`<chatId>:<messageId>`，新的在后） */
  botMessageIds: string[];
}

export function emptyTelegramData(): TelegramData {
  return {
    pollOffset: 0,
    legacyMigrated: false,
    botMessageIds: [],
  };
}

const isInt = (value: unknown): value is number => Number.isSafeInteger(value);
const isNonNegative = (value: unknown): value is number => isInt(value) && value >= 0;
const BOT_MESSAGE_KEY_RE = /^-?\d{1,20}:\d{1,20}$/;

/** 从旧内置版 telegram.json 只提取合法 token，其余字段忽略 */
export function parseLegacyToken(raw: unknown): string | undefined {
  const token = asRecord(raw)?.token;
  return typeof token === 'string' && TELEGRAM_TOKEN_PATTERN.test(token) ? token : undefined;
}

/** 宽松收窄：只保留连接器需要的字段，旧版字段直接忽略，坏字段丢掉 */
export function parseTelegramData(raw: unknown): TelegramData {
  const r = asRecord(raw) ?? {};
  const data = emptyTelegramData();
  if (typeof r.token === 'string' && TELEGRAM_TOKEN_PATTERN.test(r.token)) data.token = r.token;
  const bot = asRecord(r.bot);
  if (bot && isInt(bot.id) && typeof bot.username === 'string') {
    data.bot = {
      id: bot.id,
      username: bot.username,
      ...(typeof bot.canReadAll === 'boolean' ? { canReadAll: bot.canReadAll } : {}),
    };
  }
  if (isNonNegative(r.pollOffset)) data.pollOffset = r.pollOffset;
  data.legacyMigrated = r.legacyMigrated === true;
  if (Array.isArray(r.botMessageIds)) {
    data.botMessageIds = r.botMessageIds
      .filter((item): item is string => typeof item === 'string' && BOT_MESSAGE_KEY_RE.test(item))
      .slice(-MAX_BOT_MESSAGES);
  }
  return data;
}

export interface TelegramStore {
  /** 没写过时为空数据；token 从 secrets 取 */
  load(): Promise<TelegramData>;
  /** 串行写；写失败时 reject。token 不写进 storage */
  save(data: TelegramData): Promise<void>;
}

export function createTelegramStore(api: Pick<FynvraPluginApi, 'storage' | 'secrets'>): TelegramStore {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    async load() {
      const data = parseTelegramData(await api.storage.read());
      delete data.token;
      const token = await api.secrets.get(TOKEN_SECRET_KEY);
      if (typeof token === 'string' && TELEGRAM_TOKEN_PATTERN.test(token)) data.token = token;
      return data;
    },
    save(data) {
      // 先拍快照：排队期间内存里的数据还会变
      const { token: _token, ...rest } = data;
      const snapshot = structuredClone(rest);
      const run = tail.then(() => api.storage.write(snapshot));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

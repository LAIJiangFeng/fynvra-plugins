import { TELEGRAM_TOKEN_PATTERN } from './telegramApi.js';
import { asRecord } from './util.js';
/** api.secrets 里存 token 的键 */
export const TOKEN_SECRET_KEY = 'botToken';
/** 记住机器人发过的消息 id（判断「回复机器人」用）的条数上限 */
export const MAX_BOT_MESSAGES = 500;
export function emptyTelegramData() {
    return {
        pollOffset: 0,
        legacyMigrated: false,
        botMessageIds: [],
    };
}
const isInt = (value) => Number.isSafeInteger(value);
const isNonNegative = (value) => isInt(value) && value >= 0;
const BOT_MESSAGE_KEY_RE = /^-?\d{1,20}:\d{1,20}$/;
/** 从旧内置版 telegram.json 只提取合法 token，其余字段忽略 */
export function parseLegacyToken(raw) {
    const token = asRecord(raw)?.token;
    return typeof token === 'string' && TELEGRAM_TOKEN_PATTERN.test(token) ? token : undefined;
}
/** 宽松收窄：只保留连接器需要的字段，旧版字段直接忽略，坏字段丢掉 */
export function parseTelegramData(raw) {
    const r = asRecord(raw) ?? {};
    const data = emptyTelegramData();
    if (typeof r.token === 'string' && TELEGRAM_TOKEN_PATTERN.test(r.token))
        data.token = r.token;
    const bot = asRecord(r.bot);
    if (bot && isInt(bot.id) && typeof bot.username === 'string') {
        data.bot = {
            id: bot.id,
            username: bot.username,
            ...(typeof bot.canReadAll === 'boolean' ? { canReadAll: bot.canReadAll } : {}),
        };
    }
    if (isNonNegative(r.pollOffset))
        data.pollOffset = r.pollOffset;
    data.legacyMigrated = r.legacyMigrated === true;
    if (Array.isArray(r.botMessageIds)) {
        data.botMessageIds = r.botMessageIds
            .filter((item) => typeof item === 'string' && BOT_MESSAGE_KEY_RE.test(item))
            .slice(-MAX_BOT_MESSAGES);
    }
    return data;
}
export function createTelegramStore(api) {
    let tail = Promise.resolve();
    return {
        async load() {
            const data = parseTelegramData(await api.storage.read());
            delete data.token;
            const token = await api.secrets.get(TOKEN_SECRET_KEY);
            if (typeof token === 'string' && TELEGRAM_TOKEN_PATTERN.test(token))
                data.token = token;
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

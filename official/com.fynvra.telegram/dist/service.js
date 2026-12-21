// Telegram 连接器服务：连接与轮询、消息缓冲合并、附件下载清理、投递 bots.inbound、接收 bots.reply 发回 Telegram。
import { addMessageAttachments, cleanupStaleAttachments, downloadAttachments, mergeAttachments, rejectionSummary, removeFiles, } from './attachments.js';
import { parseBotMention, parseBugCommand } from './content.js';
import { maskTelegramToken, } from './model.js';
import { displayName, FORWARDED_MARK, isForwarded, readReply } from './quote.js';
import { createTelegramStore, emptyTelegramData, MAX_BOT_MESSAGES, parseLegacyToken, TOKEN_SECRET_KEY, } from './store.js';
import { redactToken, TELEGRAM_TOKEN_PATTERN, TelegramApiError, } from './telegramApi.js';
import { CONNECTION_TEXT } from './ui.js';
import { asRecord, errorMessage } from './util.js';
export const DEBOUNCE_MS = 3_000;
export const MAX_QUEUE_PER_GROUP = 50;
export const MAINTENANCE_INTERVAL_MS = 10 * 60_000;
const BACKOFF_START_MS = 3_000;
const BACKOFF_MAX_MS = 60_000;
const ITEM_TEXT_MAX = 4_000;
/** 被识别为要处理的消息但只有附件、没有文字时的正文 */
const ATTACHMENT_ONLY_TEXT = '（只发了附件，没有文字）';
/** 只 @ 了机器人、前后都没有内容时的正文 */
const EMPTY_MENTION_TEXT = '（只 @ 了机器人，没有写内容）';
/** 投递后 60 秒内又补发附件（R5）时的正文开头 */
const SUPPLEMENT_TEXT = '（补充了附件）';
/** 普通消息缓冲窗口：只在内存里，用来拼接同一人的 @ 或回复 */
export const CONTEXT_WINDOW_MS = 60_000;
/** 有正文、没有附件的条目投递前等图的时间（R4） */
export const ATTACH_WAIT_MS = 8_000;
/** 条目创建后连续并入消息时最多等这么久就投递（Q3） */
export const MAX_GATHER_MS = 30_000;
/** @ 前缓冲文字合计上限（Q2，与飞书插件一致） */
export const PRE_TEXT_MAX = 2_000;
/** bots.inbound 的 text 上限（UTF-8 字节） */
const MAX_INBOUND_BYTES = 64 * 1024;
/** Telegram 单条文本消息的字数上限 */
const TELEGRAM_MESSAGE_MAX_CHARS = 4_096;
const TRUNCATED_MARK = '（过长，已截断）';
/** 只引用了一条消息并 @、自己没写字时的正文 */
const QUOTE_ONLY_TEXT = '（只 @ 了机器人，并引用了一条消息）';
const BUFFER_PER_SENDER = 10;
const BUFFER_SENDERS_PER_GROUP = 200;
/** 记住最近多少条已开始投递的消息 id（TG-E：再编辑时忽略） */
const DELIVERED_MAX = 2_000;
const NO_WORKSPACE_REPLY = '这个 Bot 的工作文件夹不可用，暂时无法处理';
const QUEUE_FULL_REPLY = '现在消息太多，请稍后再发';
const MAX_LABEL_CHARS = 200;
const MAX_ATTACHMENTS = 20;
/** 条目正文：所在话题、@ 前的消息、正文（含并入的后续消息）、引用段 */
function itemText(item) {
    return [
        item.topic ? `所在话题：${item.topic}` : '',
        item.pre ?? '',
        ...item.texts,
        ...(item.quotes ?? []),
    ]
        .filter(Boolean)
        .join('\n');
}
/** 按 UTF-8 字节截取前面不超过 max 字节（不切开字符） */
function cutBytes(text, max) {
    let size = 0;
    let out = '';
    for (const ch of text) {
        size += Buffer.byteLength(ch);
        if (size > max)
            break;
        out += ch;
    }
    return out;
}
/**
 * Q4：投递正文超过 bots.inbound 上限时依次截短引用文字、@ 前的消息，最后是正文本身。
 * build 把各部分和附件说明拼成完整正文。
 */
export function fitPrompt(parts, build) {
    let current = parts;
    let prompt = build(current);
    for (const key of ['quotes', 'pre', 'texts']) {
        const over = Buffer.byteLength(prompt) - MAX_INBOUND_BYTES;
        if (over <= 0)
            break;
        const value = current[key];
        const text = Array.isArray(value) ? value.join('\n') : (value ?? '');
        if (!text)
            continue;
        // 多留 256 字节余量给截断标注
        const cut = `${cutBytes(text, Math.max(0, Buffer.byteLength(text) - over - 256))}${TRUNCATED_MARK}`;
        current = { ...current, [key]: key === 'pre' ? cut : [cut] };
        prompt = build(current);
    }
    return Buffer.byteLength(prompt) > MAX_INBOUND_BYTES
        ? cutBytes(prompt, MAX_INBOUND_BYTES)
        : prompt;
}
/** Q2：@ 前缓冲里的文字，按时间顺序，合计最多 PRE_TEXT_MAX 字；超出时保留最近的 */
function preText(list) {
    const kept = [];
    let size = 0;
    for (const { text } of [...list].reverse()) {
        if (!text)
            continue;
        if (size + text.length > PRE_TEXT_MAX) {
            // 最近的一条就超长：截断它；否则丢掉更早的
            if (kept.length === 0)
                kept.push(`${text.slice(0, PRE_TEXT_MAX)}${TRUNCATED_MARK}`);
            break;
        }
        kept.push(text);
        size += text.length;
    }
    if (kept.length === 0)
        return undefined;
    return [
        `（以下是该用户在 @ 前 1 分钟内发的 ${kept.length} 条消息，可能是这条消息的上下文）`,
        ...kept.reverse(),
    ].join('\n');
}
/** 按 Telegram 4096 字上限切分长回复：优先在换行处切，不拆开 UTF-16 代理对 */
export function splitReply(text, maxChars = TELEGRAM_MESSAGE_MAX_CHARS) {
    if (text.length <= maxChars)
        return text.trim() ? [text] : [];
    const chunks = [];
    let remaining = text;
    while (remaining.length > maxChars) {
        let cut = remaining.lastIndexOf('\n', maxChars);
        if (cut <= 0 || remaining.slice(0, cut).trim() === '') {
            cut = maxChars;
            const code = remaining.charCodeAt(cut - 1);
            if (code >= 0xd800 && code <= 0xdbff)
                cut -= 1;
        }
        const part = remaining.slice(0, cut);
        if (part.trim() !== '')
            chunks.push(part);
        remaining = remaining.slice(remaining[cut] === '\n' ? cut + 1 : cut);
    }
    if (remaining.trim() !== '')
        chunks.push(remaining);
    return chunks;
}
function isGroupChat(chat) {
    return chat?.type === 'group' || chat?.type === 'supergroup';
}
function parseIntId(raw) {
    if (typeof raw !== 'string' || !/^-?\d{1,20}$/.test(raw))
        return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : undefined;
}
export function createTelegramService(deps) {
    const { api } = deps;
    const store = createTelegramStore(api);
    const now = deps.now ?? Date.now;
    const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
    const attachWaitMs = deps.attachWaitMs ?? ATTACH_WAIT_MS;
    const wait = deps.sleep ??
        ((ms, signal) => new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            signal.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
        }));
    let data = emptyTelegramData();
    let connection = 'no-token';
    let poll;
    let maintenanceTimer;
    let stopped = false;
    const unsubscribes = [];
    let lastWrite = Promise.resolve();
    const listeners = new Set();
    const queues = new Map();
    const chatTimers = new Map();
    const pumping = new Set();
    /** 每个会话、每个发送者最近 60 秒的普通消息（只在内存里；Map 的顺序即最近活跃顺序） */
    const buffers = new Map();
    /** 每个群、每个发送者最近一次开始投递的时间（R5） */
    const recent = new Map();
    /** 已开始投递的消息（`chatId:messageId`，按插入顺序保留最近 DELIVERED_MAX 条） */
    const deliveredIds = new Set();
    /** 已投递给 bots.inbound、等待 bots.reply 的附件文件路径（`chatId:messageId`） */
    const pendingAttachments = new Map();
    /** 同一个 chat 的回复按顺序发送 */
    const sendTails = new Map();
    const safe = (text) => redactToken(text, data.token);
    const warn = (message) => api.log('warn', safe(message));
    const msgKey = (chatId, messageId) => `${chatId}:${messageId}`;
    /** 条目被丢弃：删掉已下载的附件文件 */
    const discardFiles = (items) => {
        for (const item of items) {
            if (!item.downloaded)
                continue;
            void removeFiles(item.downloaded.paths);
            delete item.downloaded;
        }
    };
    const dropQueue = (chatId) => {
        discardFiles(queues.get(chatId) ?? []);
        queues.delete(chatId);
        buffers.delete(chatId);
        recent.delete(chatId);
    };
    const dropPendingFiles = (key, paths) => {
        if (paths.length === 0)
            return;
        const current = pendingAttachments.get(key);
        if (current) {
            const left = current.filter((p) => !paths.includes(p));
            if (left.length > 0)
                pendingAttachments.set(key, left);
            else
                pendingAttachments.delete(key);
        }
        void removeFiles(paths);
    };
    const markDelivered = (chatId, ids) => {
        for (const id of ids)
            deliveredIds.add(`${chatId}:${id}`);
        for (const key of deliveredIds) {
            if (deliveredIds.size <= DELIVERED_MAX)
                break;
            deliveredIds.delete(key);
        }
    };
    /** 丢掉超过 60 秒的缓冲与 R5 记录（缓冲按消息时间，R5 按本机时间） */
    const pruneContext = (chatId, messageTime) => {
        const senders = buffers.get(chatId);
        for (const [fromId, list] of senders ?? []) {
            const kept = list.filter((m) => messageTime - m.date <= CONTEXT_WINDOW_MS);
            if (kept.length === 0)
                senders?.delete(fromId);
            else
                senders?.set(fromId, kept);
        }
        if (senders?.size === 0)
            buffers.delete(chatId);
        const records = recent.get(chatId);
        for (const [fromId, at] of records ?? []) {
            if (now() - at > CONTEXT_WINDOW_MS)
                records?.delete(fromId);
        }
        if (records?.size === 0)
            recent.delete(chatId);
    };
    const bufferMessage = (chatId, fromId, entry) => {
        const senders = buffers.get(chatId) ?? new Map();
        const list = senders.get(fromId) ?? [];
        list.push(entry);
        if (list.length > BUFFER_PER_SENDER)
            list.splice(0, list.length - BUFFER_PER_SENDER);
        // 重新插入：最近活跃的发送者排在最后，超出时丢最久没说话的
        senders.delete(fromId);
        senders.set(fromId, list);
        for (const oldest of senders.keys()) {
            if (senders.size <= BUFFER_SENDERS_PER_GROUP)
                break;
            senders.delete(oldest);
        }
        buffers.set(chatId, senders);
    };
    /** 取出同一发送者在 time 之前 60 秒内的缓冲（按时间顺序），不移除 */
    const bufferedBefore = (chatId, fromId, time) => (buffers.get(chatId)?.get(fromId) ?? []).filter((m) => m.date <= time && time - m.date <= CONTEXT_WINDOW_MS);
    const unbuffer = (chatId, fromId, used) => {
        const senders = buffers.get(chatId);
        const left = (senders?.get(fromId) ?? []).filter((m) => !used.includes(m));
        if (left.length > 0)
            senders?.set(fromId, left);
        else
            senders?.delete(fromId);
    };
    const hasFiles = (item) => item.files.refs.length + item.files.rejected.length > 0;
    /** 投递前等多久：已带附件的 3 秒，只有文字的多等一会儿图（R4） */
    const readyDelay = (item) => (hasFiles(item) ? debounceMs : attachWaitMs);
    // ---------- 状态与落盘 ----------
    const persist = () => {
        const write = store.save(data);
        lastWrite = write.catch((error) => warn(`保存插件数据失败：${errorMessage(error)}`));
        return write;
    };
    const emit = () => {
        for (const listener of listeners) {
            try {
                listener();
            }
            catch (error) {
                warn(`变更监听失败：${errorMessage(error)}`);
            }
        }
    };
    const reportStatus = (conn) => {
        const payload = conn === 'connected'
            ? { connected: true }
            : conn === 'connecting'
                ? { connected: false }
                : {
                    connected: false,
                    error: safe(conn === 'no-token' ? '未配置 Bot Token' : CONNECTION_TEXT[conn]).slice(0, 500),
                };
        void api.bots
            .status(payload)
            .catch((error) => warn(`上报连接状态失败：${errorMessage(error)}`));
    };
    const setConnection = (next) => {
        if (connection === next)
            return;
        connection = next;
        reportStatus(next);
        emit();
    };
    const idleConnection = () => (data.token ? 'connecting' : 'no-token');
    // ---------- 机器人消息列表与发送 ----------
    const recordBotMessage = (chatId, messageId) => {
        const key = msgKey(chatId, messageId);
        data.botMessageIds = [...data.botMessageIds, key].slice(-MAX_BOT_MESSAGES);
        void persist().catch(() => undefined);
    };
    const hasBotMessage = (chatId, messageId) => data.botMessageIds.includes(msgKey(chatId, messageId));
    /** 发送单条纯文本回复；带 replyTo 失败时改成不带回复直接发 */
    const sendSingleReply = async (chatId, text, replyTo) => {
        const token = data.token;
        if (!token || text.trim() === '')
            return;
        try {
            const sent = await deps.telegram.sendMessage(token, {
                chatId,
                text,
                ...(replyTo === undefined ? {} : { replyTo }),
            });
            recordBotMessage(chatId, sent.messageId);
        }
        catch (error) {
            if (replyTo !== undefined) {
                try {
                    const sent = await deps.telegram.sendMessage(token, { chatId, text });
                    recordBotMessage(chatId, sent.messageId);
                    return;
                }
                catch (retryError) {
                    warn(`发送消息失败（${chatId}）：${errorMessage(retryError)}`);
                    return;
                }
            }
            warn(`发送消息失败（${chatId}）：${errorMessage(error)}`);
        }
    };
    const enqueueSend = (chatId, task) => {
        const prev = sendTails.get(chatId) ?? Promise.resolve();
        const next = prev.then(task, task);
        sendTails.set(chatId, next);
        void next.finally(() => {
            if (sendTails.get(chatId) === next)
                sendTails.delete(chatId);
        });
        return next;
    };
    const handleBotReply = (payload) => {
        const record = asRecord(payload);
        const chatId = parseIntId(record?.chatId);
        if (chatId === undefined)
            return Promise.resolve();
        const replyTo = parseIntId(record?.replyToMessageId);
        const text = typeof record?.text === 'string' ? record.text : '';
        const key = replyTo !== undefined ? msgKey(chatId, replyTo) : undefined;
        const paths = key ? (pendingAttachments.get(key) ?? []) : [];
        if (key)
            pendingAttachments.delete(key);
        return enqueueSend(chatId, async () => {
            try {
                if (stopped || text.trim() === '' || !data.token)
                    return;
                const chunks = splitReply(text);
                for (let i = 0; i < chunks.length; i++) {
                    if (stopped)
                        break;
                    await sendSingleReply(chatId, chunks[i], i === 0 ? replyTo : undefined);
                }
            }
            finally {
                if (paths.length > 0)
                    await removeFiles(paths);
            }
        });
    };
    // ---------- 投递 bots.inbound ----------
    const scheduleChat = (chatId, delay) => {
        clearTimeout(chatTimers.get(chatId));
        if (stopped)
            return;
        chatTimers.set(chatId, setTimeout(() => {
            chatTimers.delete(chatId);
            void pumpChat(chatId);
        }, delay));
    };
    /**
     * 下一个可以投递的条目：每个发送者只看他最早的一条（保持同一人内的顺序），
     * 未就绪的不挡住别人已就绪的；都没就绪时返回最早的就绪时间。
     */
    const pickReady = (queue) => {
        const seen = new Set();
        let wake = Number.POSITIVE_INFINITY;
        for (const item of queue) {
            if (seen.has(item.fromId))
                continue;
            seen.add(item.fromId);
            if (item.readyAt <= now())
                return { item, wake: 0 };
            wake = Math.min(wake, item.readyAt);
        }
        return { wake };
    };
    const pumpChat = async (chatId) => {
        if (pumping.has(chatId) || stopped)
            return;
        const queue = queues.get(chatId);
        if (!queue || queue.length === 0)
            return;
        const next = pickReady(queue);
        if (!next.item) {
            scheduleChat(chatId, next.wake - now());
            return;
        }
        const item = next.item;
        pumping.add(chatId);
        try {
            if (item.awaiting) {
                // 60 秒没等到后一条：用占位正文投递
                item.awaiting = false;
                item.texts = [EMPTY_MENTION_TEXT];
            }
            if (!item.started) {
                item.started = true;
                if (item.chatType === 'group') {
                    const records = recent.get(chatId) ?? new Map();
                    records.set(item.fromId, now());
                    recent.set(chatId, records);
                }
                markDelivered(chatId, item.messageIds);
            }
            if (!item.downloaded) {
                const token = data.token;
                item.downloaded = token
                    ? await downloadAttachments({
                        dataDir: api.dataDir,
                        token,
                        telegram: deps.telegram,
                        refs: item.files.refs,
                        warn,
                    })
                    : {
                        attachments: [],
                        paths: [],
                        rejected: item.files.refs.map((ref) => ({ name: ref.name, reason: 'download-failed' })),
                    };
                // 下载期间条目被丢弃（机器人被踢、服务停止等）：文件随之删除
                if (stopped || !queues.get(chatId)?.includes(item)) {
                    discardFiles([item]);
                    return;
                }
            }
            const downloaded = item.downloaded;
            const rejectedLine = rejectionSummary([...item.files.rejected, ...downloaded.rejected]);
            let text = fitPrompt(item, (parts) => {
                const body = itemText(parts);
                return [body, rejectedLine].filter(Boolean).join('\n');
            });
            if (text.trim() === '' && downloaded.attachments.length === 0) {
                text = EMPTY_MENTION_TEXT;
            }
            // 从队列移除；附件所有权先转交 pendingAttachments，确保 bots.reply 无论何时到达都能正确清理
            const at = queue.indexOf(item);
            if (at >= 0)
                queue.splice(at, 1);
            if (queue.length === 0 && queues.get(chatId) === queue)
                queues.delete(chatId);
            const key = msgKey(item.chatId, item.replyTo);
            const paths = [...downloaded.paths];
            delete item.downloaded;
            if (paths.length > 0) {
                const prev = pendingAttachments.get(key);
                pendingAttachments.set(key, prev ? [...prev, ...paths] : paths);
            }
            let result;
            try {
                result = await api.bots.inbound({
                    chatId: String(item.chatId),
                    chatType: item.chatType,
                    chatTitle: item.chatTitle.slice(0, MAX_LABEL_CHARS),
                    sender: { id: String(item.fromId), label: item.sender.slice(0, MAX_LABEL_CHARS) },
                    messageId: String(item.replyTo),
                    text,
                    ...(downloaded.attachments.length > 0
                        ? { attachments: downloaded.attachments.slice(0, MAX_ATTACHMENTS) }
                        : {}),
                });
            }
            catch (error) {
                dropPendingFiles(key, paths);
                warn(`投递消息失败：${errorMessage(error)}`);
                return;
            }
            if (!result.accepted) {
                dropPendingFiles(key, paths);
                if (result.reason === 'no-workspace') {
                    await enqueueSend(item.chatId, () => sendSingleReply(item.chatId, NO_WORKSPACE_REPLY, item.replyTo));
                }
                else if (result.reason === 'queue-full') {
                    await enqueueSend(item.chatId, () => sendSingleReply(item.chatId, QUEUE_FULL_REPLY, item.replyTo));
                }
            }
        }
        catch (error) {
            warn(`投递消息失败：${errorMessage(error)}`);
        }
        finally {
            pumping.delete(chatId);
            if (!stopped && (queues.get(chatId)?.length ?? 0) > 0) {
                scheduleChat(chatId, 0);
            }
        }
    };
    // ---------- 接收消息 ----------
    const handleMessage = (message) => {
        const chat = message.chat;
        const chatType = chat?.type === 'private' ? 'p2p' : isGroupChat(chat) ? 'group' : null;
        if (!chatType)
            return; // 频道等忽略
        const bot = data.bot;
        if (!bot)
            return;
        const from = message.from;
        if (!from || from.is_bot || !Number.isSafeInteger(from.id))
            return;
        const chatTitle = chatType === 'p2p' ? displayName(from).slice(0, MAX_LABEL_CHARS) : (chat.title ?? '').slice(0, MAX_LABEL_CHARS);
        // 图片、文件消息的文字与 @ 在 caption / caption_entities 里
        const rawText = message.text ?? message.caption;
        const text = typeof rawText === 'string' ? rawText : '';
        const entities = message.entities ?? message.caption_entities;
        const files = { refs: [], rejected: [] };
        const attachments = addMessageAttachments(files, message);
        const time = message.date * 1000;
        const mediaGroupId = typeof message.media_group_id === 'string' ? message.media_group_id : undefined;
        // TG5：转发来的消息在文字前标明，不写原作者
        const forwarded = isForwarded(message);
        const mark = (s) => (s && forwarded ? `${FORWARDED_MARK}${s}` : s);
        // Q1 / TG1–TG4：被引用的消息与所在话题
        const reply = readReply(message, bot.id);
        const quoted = reply.quoted;
        const queue = queues.get(chat.id) ?? [];
        pruneContext(chat.id, time);
        // 这个人还没开始投递的最新条目（已开始下载或投递的不再并入）
        const open = [...queue].reverse().find((item) => item.fromId === from.id && !item.started);
        if (mediaGroupId !== undefined && open?.mediaGroupId === mediaGroupId) {
            // 相册的其余消息（通常没有配文和 @）：并入同一人同一相册的条目
            if (text.trim())
                open.texts.push(mark(text.trim()).slice(0, ITEM_TEXT_MAX));
            open.messageIds.push(message.message_id);
            mergeAttachments(open.files, files);
            open.lastDate = time;
            open.readyAt = now() + debounceMs;
            scheduleChat(chat.id, 0);
            return;
        }
        if (!text && !attachments)
            return;
        let body;
        if (chatType === 'p2p') {
            // 私聊直接当作发给机器人的消息
            body = text.trim();
        }
        else {
            const repliedToBot = quoted !== undefined &&
                (quoted.fromBot ||
                    (quoted.messageId !== undefined && hasBotMessage(chat.id, quoted.messageId)));
            if (repliedToBot) {
                body = parseBugCommand(text, bot.username) ?? text.trim();
            }
            else {
                // /bug[@bot] 优先，其次 @本 bot；其余消息走缓冲/等图逻辑
                body =
                    parseBugCommand(text, bot.username) ??
                        parseBotMention(text, entities, bot.username);
            }
        }
        if (body !== null)
            body = mark(body);
        const caption = mark(text.trim());
        /** 这条消息要投递：带上所在话题、引用段和被引用消息的附件（与自己的附件共用数量上限） */
        const addQuote = (item) => {
            if (reply.topic && !item.topic)
                item.topic = reply.topic;
            if (!quoted)
                return;
            (item.quotes ??= []).push(quoted.segment);
            mergeAttachments(item.files, quoted.files);
            // 被引用的消息还在这个人的缓冲里：去掉，免得再作为「@ 之前的消息」出现
            const dup = (buffers.get(chat.id)?.get(from.id) ?? []).filter((m) => m.messageId === quoted.messageId);
            if (dup.length > 0)
                unbuffer(chat.id, from.id, dup);
        };
        /** 把这条消息并入已有条目，重新计算投递时间 */
        const mergeInto = (item, content) => {
            if (content)
                item.texts.push(content.slice(0, ITEM_TEXT_MAX));
            item.messageIds.push(message.message_id);
            mergeAttachments(item.files, files);
            addQuote(item);
            if (mediaGroupId !== undefined)
                item.mediaGroupId = mediaGroupId;
            item.lastDate = time;
            // Q3：每并入一条重新计时，但从开始收集算起最多等 MAX_GATHER_MS
            item.readyAt = Math.min(now() + readyDelay(item), item.gatherStart + MAX_GATHER_MS);
            scheduleChat(chat.id, 0);
        };
        /** 并入的后一条：标明来源（插件生成的说明，用户原文接在后面） */
        const after = (content) => content
            ? `（以下是该用户在 @ 后发的消息）\n${content}`
            : attachments
                ? '（该用户在 @ 后发的附件已并入本条）'
                : '';
        const enqueue = (item) => {
            queue.push(item);
            if (queue.length > MAX_QUEUE_PER_GROUP) {
                discardFiles(queue.splice(0, queue.length - MAX_QUEUE_PER_GROUP));
            }
            queues.set(chat.id, queue);
            scheduleChat(chat.id, 0);
        };
        const newItem = (texts) => ({
            chatId: chat.id,
            chatType,
            chatTitle,
            fromId: from.id,
            sender: displayName(from),
            messageIds: [message.message_id],
            replyTo: message.message_id,
            texts,
            files: { refs: [], rejected: [] },
            ...(mediaGroupId !== undefined ? { mediaGroupId } : {}),
            lastDate: time,
            readyAt: now(),
            gatherStart: now(),
        });
        // R3：等待中的空 @ 收到同一人的下一条（普通消息或 @ 都算），并入后按正常节奏投递
        if (open?.awaiting && now() < open.readyAt) {
            const content = after(body ?? caption);
            if (!content && !quoted) {
                open.messageIds.push(message.message_id); // 又一个空 @：继续等
                return;
            }
            open.awaiting = false;
            open.gatherStart = now();
            mergeInto(open, content);
            return;
        }
        if (body === null) {
            // 群聊普通消息
            if (open &&
                !open.awaiting &&
                (attachments || ((caption || quoted) && now() < open.readyAt))) {
                // R4：还没投递的条目在等图，附件和配文一起并入；Q3：还在等待里时纯文字（及其引用）也并入
                mergeInto(open, after(caption));
                return;
            }
            const lastAt = recent.get(chat.id)?.get(from.id);
            if (!open && attachments && lastAt !== undefined && now() - lastAt <= CONTEXT_WINDOW_MS) {
                // R5：投递后 60 秒内补发的附件
                const item = newItem([`${SUPPLEMENT_TEXT}${caption}`.slice(0, ITEM_TEXT_MAX)]);
                mergeAttachments(item.files, files);
                addQuote(item);
                item.readyAt = now() + readyDelay(item);
                enqueue(item);
                return;
            }
            // 其余只暂存在内存里，等这个人自己的 @ 或回复来取
            bufferMessage(chat.id, from.id, {
                messageId: message.message_id,
                date: time,
                text: caption.slice(0, ITEM_TEXT_MAX),
                files,
                hasFiles: attachments,
            });
            return;
        }
        if (open &&
            !open.awaiting &&
            (time - open.lastDate <= DEBOUNCE_MS || (chatType === 'p2p' && now() < open.readyAt))) {
            // 同一人短时间内连续发的合成一条
            mergeInto(open, body || (attachments ? ATTACHMENT_ONLY_TEXT : ''));
            return;
        }
        // R2 / Q2：并入同一人前 60 秒内缓冲的全部普通消息——附件一律并入，文字按时间顺序带上（被引用的那条除外）
        const item = newItem([]);
        const used = bufferedBefore(chat.id, from.id, time)
            .filter((m) => quoted?.messageId === undefined || m.messageId !== quoted.messageId)
            .sort((a, b) => a.date - b.date || a.messageId - b.messageId);
        const withFiles = used.filter((m) => m.hasFiles);
        for (const m of withFiles)
            mergeAttachments(item.files, m.files);
        mergeAttachments(item.files, files);
        const ownFiles = hasFiles(item);
        addQuote(item);
        const pre = preText(used);
        if (pre)
            item.pre = pre;
        const ago = (m) => Math.max(0, Math.round((time - m.date) / 1000));
        if (body)
            item.texts.push(body.slice(0, ITEM_TEXT_MAX));
        else if (!pre && ownFiles)
            item.texts.push(ATTACHMENT_ONLY_TEXT);
        // 只引用 + @：算有内容，不走「空 @ 等下一条」
        else if (quoted)
            item.texts.push(QUOTE_ONLY_TEXT);
        const first = withFiles[0];
        if (first) {
            item.texts.push(`（该用户在 @ 前 ${ago(first)} 秒内发的 ${withFiles.length} 条图片/文件消息已并入本条）`);
        }
        item.messageIds = [...used.map((m) => m.messageId), message.message_id];
        unbuffer(chat.id, from.id, used);
        if (item.texts.length === 0 && !item.pre) {
            // R3：前面也没有内容，等这个人的后一条
            item.awaiting = true;
            item.readyAt = now() + CONTEXT_WINDOW_MS;
        }
        else {
            item.readyAt = now() + readyDelay(item);
        }
        enqueue(item);
    };
    /**
     * TG-E：编辑后的消息。还没作为有效消息投递或排队、编辑后 @ 了机器人或是 /bug 的，当作一条新消息处理；其余忽略。
     */
    const handleEdit = (raw) => {
        const record = asRecord(raw);
        const chat = asRecord(record?.chat);
        const bot = data.bot;
        if (!record ||
            !bot ||
            typeof chat?.id !== 'number' ||
            !isGroupChat(chat) ||
            typeof record.message_id !== 'number' ||
            typeof record.date !== 'number' ||
            typeof asRecord(record.from)?.id !== 'number') {
            return;
        }
        const message = record;
        const chatId = message.chat.id;
        const id = message.message_id;
        const fromId = message.from.id;
        const handled = deliveredIds.has(`${chatId}:${id}`) ||
            (queues.get(chatId) ?? []).some((item) => item.messageIds.includes(id));
        if (handled)
            return;
        const rawText = message.text ?? message.caption;
        const text = typeof rawText === 'string' ? rawText : '';
        const entities = message.entities ?? message.caption_entities;
        if (parseBugCommand(text, bot.username) === null &&
            parseBotMention(text, entities, bot.username) === null) {
            return;
        }
        // 去掉缓冲里的旧版本，免得再作为「@ 前的消息」重复出现
        const old = (buffers.get(chatId)?.get(fromId) ?? []).filter((m) => m.messageId === id);
        if (old.length > 0)
            unbuffer(chatId, fromId, old);
        const editDate = record.edit_date;
        handleMessage({ ...message, date: typeof editDate === 'number' ? editDate : message.date });
    };
    const handleUpdate = (update) => {
        if (update.message) {
            handleMessage(update.message);
            return;
        }
        if (update.edited_message !== undefined) {
            handleEdit(update.edited_message);
            return;
        }
        const member = update.my_chat_member;
        if (!member || !isGroupChat(member.chat))
            return;
        const status = member.new_chat_member.status;
        if (status === 'left' || status === 'kicked') {
            dropQueue(member.chat.id);
        }
    };
    // ---------- 轮询 ----------
    const pollLoop = async (signal) => {
        const token = data.token;
        if (!token)
            return;
        let delay = 0;
        let ready = false;
        setConnection('connecting');
        while (!signal.aborted) {
            try {
                if (!ready) {
                    data.bot = await deps.telegram.getMe(token, signal);
                    ready = true;
                    // getMe 成功即已连接，不等第一次长轮询返回
                    setConnection('connected');
                    await deps.telegram
                        .setMyCommands(token, signal)
                        .catch((error) => warn(`注册 /bug 命令失败：${errorMessage(error)}`));
                }
                const updates = await deps.telegram.getUpdates(token, data.pollOffset, signal);
                if (signal.aborted)
                    break;
                delay = 0;
                setConnection('connected');
                if (updates.length === 0)
                    continue;
                // 先前进 offset 并尝试落盘；写盘失败只记 warn、照常处理这一批
                data.pollOffset = Math.max(...updates.map((update) => update.update_id)) + 1;
                await persist().catch(() => undefined); // persist 内已记 warn
                for (const update of updates) {
                    try {
                        handleUpdate(update);
                    }
                    catch (error) {
                        warn(`处理 update 失败：${errorMessage(error)}`);
                    }
                }
            }
            catch (error) {
                if (signal.aborted)
                    break;
                const kind = error instanceof TelegramApiError ? error.kind : 'network';
                setConnection(kind === 'unauthorized'
                    ? 'unauthorized'
                    : kind === 'conflict'
                        ? 'conflict'
                        : kind === 'api'
                            ? 'api-error'
                            : 'network-error');
                warn(`轮询失败：${errorMessage(error)}`);
                if (kind === 'unauthorized')
                    break; // token 无效，等用户换 token
                delay = delay === 0 ? BACKOFF_START_MS : Math.min(delay * 2, BACKOFF_MAX_MS);
                await wait(delay, signal);
            }
        }
    };
    const startPolling = () => {
        if (poll || stopped || !data.token)
            return;
        const controller = new AbortController();
        const done = pollLoop(controller.signal).catch((error) => warn(`轮询意外退出：${errorMessage(error)}`));
        poll = { controller, done };
    };
    const stopPolling = async () => {
        const current = poll;
        if (!current)
            return;
        poll = undefined;
        current.controller.abort();
        await current.done;
    };
    // ---------- 旧数据迁移 ----------
    /** 第一次启动：从旧内置版 telegram.json 只导入 token（存进 secrets），然后由宿主改名留底 */
    const migrateLegacy = async () => {
        if (data.legacyMigrated)
            return;
        try {
            const raw = await api.legacy.telegramData();
            if (raw !== null && raw !== undefined) {
                const token = parseLegacyToken(raw);
                if (token && !data.token) {
                    await api.secrets.set(TOKEN_SECRET_KEY, token);
                    data.token = token;
                    api.log('info', '已导入内置 Telegram 的 token');
                }
            }
            data.legacyMigrated = true;
            await store.save(data);
            await api.legacy.telegramMigrated();
        }
        catch (error) {
            warn(`迁移内置 Telegram 数据失败，按现有数据继续：${errorMessage(error)}`);
        }
    };
    // ---------- 对外接口 ----------
    const view = () => ({
        connection: poll ? connection : idleConnection(),
        ...(data.token ? { tokenMasked: maskTelegramToken(data.token) } : {}),
        ...(data.bot ? { bot: { ...data.bot } } : {}),
    });
    const saveOrError = async () => {
        try {
            await persist();
            return { ok: true };
        }
        catch (error) {
            return { ok: false, error: safe(`保存失败：${errorMessage(error)}`) };
        }
    };
    async function maintain() {
        // 没人再说话的群：缓冲也要过期即删
        for (const chatId of new Set([...buffers.keys(), ...recent.keys()])) {
            pruneContext(chatId, now());
        }
        for (const chatId of queues.keys())
            void pumpChat(chatId);
    }
    const service = {
        async start() {
            stopped = false;
            try {
                data = await store.load();
            }
            catch (error) {
                warn(`读取插件数据失败，按空数据继续：${errorMessage(error)}`);
                data = emptyTelegramData();
            }
            await migrateLegacy();
            // 上次运行残留的附件（崩溃、停止时未删）：文件 mtime 是真实时间，用 Date.now
            void cleanupStaleAttachments(api.dataDir, Date.now());
            connection = idleConnection();
            reportStatus(connection);
            unsubscribes.push(api.on('bots.reply', (payload) => {
                void handleBotReply(payload);
            }));
            maintenanceTimer = setInterval(() => void maintain(), MAINTENANCE_INTERVAL_MS);
            maintenanceTimer.unref?.();
            startPolling();
            emit();
        },
        async stop() {
            stopped = true;
            clearInterval(maintenanceTimer);
            maintenanceTimer = undefined;
            for (const timer of chatTimers.values())
                clearTimeout(timer);
            chatTimers.clear();
            for (const queue of queues.values())
                discardFiles(queue);
            queues.clear();
            buffers.clear();
            recent.clear();
            pendingAttachments.clear();
            for (const off of unsubscribes.splice(0))
                off();
            await stopPolling();
            await Promise.allSettled([...sendTails.values()]);
            await lastWrite;
        },
        getState: view,
        async setToken(token) {
            if (token === null) {
                await stopPolling();
                try {
                    await api.secrets.set(TOKEN_SECRET_KEY, null);
                }
                catch (error) {
                    return { ok: false, error: `清除 token 失败：${errorMessage(error)}` };
                }
                delete data.token;
                delete data.bot;
                data.pollOffset = 0;
                setConnection('no-token');
                await persist().catch(() => undefined);
                emit();
                return { ok: true };
            }
            if (typeof token !== 'string' || !TELEGRAM_TOKEN_PATTERN.test(token)) {
                return { ok: false, error: 'Bot Token 格式不对' };
            }
            let bot;
            try {
                bot = await deps.telegram.getMe(token);
            }
            catch (error) {
                const kind = error instanceof TelegramApiError ? error.kind : 'network';
                return {
                    ok: false,
                    error: kind === 'unauthorized'
                        ? 'Telegram 拒绝了这个 token'
                        : kind === 'network'
                            ? redactToken(`连不上 api.telegram.org（${errorMessage(error).replace(/^getMe:\s*/, '')}）：请确认 VPN 或代理已开启；网络代理默认跟随系统代理，也可以在「设置 → 通用 → 网络代理」改用手动代理`, token)
                            : redactToken(`验证 token 失败：${errorMessage(error)}`, token),
                };
            }
            await stopPolling();
            try {
                await api.secrets.set(TOKEN_SECRET_KEY, token);
            }
            catch (error) {
                return { ok: false, error: redactToken(`保存 token 失败：${errorMessage(error)}`, token) };
            }
            if (data.token !== token)
                data.pollOffset = 0;
            data.token = token;
            data.bot = bot;
            const saved = await saveOrError();
            if (!saved.ok)
                return saved;
            setConnection(idleConnection());
            startPolling();
            emit();
            return { ok: true };
        },
        onChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        maintain,
    };
    return service;
}

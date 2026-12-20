// 飞书连接器服务：长连接收事件、消息聚合与上下文读取、调用 bots.inbound、处理 bots.reply 回发飞书。
import { chatFallbackTitle, maskSecret, } from './model.js';
import { cleanupStaleAttachments, downloadAttachments, mergeAttachments, rejectionSummary, removeFiles, } from './attachments.js';
import { BOT_REPLIES } from './content.js';
import { APP_ID_PATTERN, APP_SECRET_PATTERN, FeishuApiError, redactSecrets, splitTextMessage, } from './feishuApi.js';
import { parseMessage } from './message.js';
import { fitBytes, forwardRecord, joinBody, MAX_GATHER_MS, memberLabel, READ_TIMEOUT_MS, readFailure, renderBody, } from './reading.js';
import { createFeishuStore, emptyFeishuData, MAX_BOT_MESSAGES, SECRET_KEY, } from './store.js';
import { asRecord, errorMessage } from './util.js';
export const DEBOUNCE_MS = 3_000;
export const MAX_QUEUE_PER_GROUP = 50;
export const MAINTENANCE_INTERVAL_MS = 10 * 60_000;
const BACKOFF_START_MS = 3_000;
const BACKOFF_MAX_MS = 60_000;
const ITEM_TEXT_MAX = 4_000;
const FIELD_ID_MAX = 200;
const STATUS_ERROR_MAX = 500;
/** 普通消息缓冲窗口：只在内存里，用来拼接同一人的 @ 或回复 */
export const CONTEXT_WINDOW_MS = 60_000;
/** 有正文、没有附件的条目投递前等图的时间（R4） */
export const ATTACH_WAIT_MS = 8_000;
const BUFFER_PER_SENDER = 10;
const BUFFER_SENDERS_PER_GROUP = 200;
/** 去重：记住最近处理过的消息 id 的条数（长连接可能重推同一事件） */
const SEEN_MESSAGES_MAX = 1_000;
export { memberLabel };
/** 最多等 ms，超时按读取失败处理 */
const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new FeishuApiError('network', 'timeout')), ms);
    promise.then((value) => {
        clearTimeout(timer);
        resolve(value);
    }, (error) => {
        clearTimeout(timer);
        reject(error);
    });
});
/** 连接失败时给人看的说明（不带密钥） */
const CONNECTION_ERROR_TEXT = {
    unauthorized: 'App ID 或 App Secret 不对',
    'not-ready': '应用还没发布，或没开启机器人能力：在飞书开放平台发布版本后再试',
    network: '连不上飞书',
};
const connectionOf = (kind) => kind === 'unauthorized'
    ? 'unauthorized'
    : kind === 'not-ready'
        ? 'not-ready'
        : kind === 'network'
            ? 'network-error'
            : 'api-error';
const attachmentKey = (chatId, messageId) => `${chatId}\u0000${messageId}`;
export function createFeishuService(deps) {
    const { api } = deps;
    const store = createFeishuStore(api);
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
    let data = emptyFeishuData();
    let connection = 'no-credentials';
    /** 最近一次连接失败的说明（已打码） */
    let connectionError;
    let lastStatusKey;
    /** 长连接：abort 后停止重试并关掉 */
    let link;
    /** 最近处理过的消息 id（长连接可能重推） */
    const seenMessages = new Set();
    let maintenanceTimer;
    let stopped = false;
    const unsubscribes = [];
    let lastWrite = Promise.resolve();
    let replyTail = Promise.resolve();
    const listeners = new Set();
    const queues = new Map();
    const chatTimers = new Map();
    const pumping = new Set();
    /** 已交给 bots.inbound 且等待 bots.reply 的附件路径：`<chatId>\0<messageId>` → paths */
    const pendingAttachments = new Map();
    /** 每个群、每个发送者最近 60 秒的普通消息（只在内存里；Map 的顺序即最近活跃顺序） */
    const buffers = new Map();
    /** 已经去接口取过群名的会话（本次运行内只取一次） */
    const titleFetched = new Set();
    const chatTitles = new Map();
    const safe = (text) => redactSecrets(text, [data.appSecret]);
    const creds = () => data.appId && data.appSecret ? { appId: data.appId, appSecret: data.appSecret } : undefined;
    const warn = (message) => api.log('warn', safe(message));
    /** 条目被丢弃：删掉已下载的附件文件 */
    const discardFiles = (items) => {
        for (const item of items) {
            if (!item.downloaded)
                continue;
            void removeFiles(item.downloaded.paths);
            delete item.downloaded;
        }
    };
    /** 丢掉超过 60 秒的缓冲 */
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
    /** 重新计算投递时间：从条目创建算起最多等 MAX_GATHER_MS（Q3） */
    const scheduleReady = (item) => {
        item.readyAt = Math.min(now() + readyDelay(item), item.createdAt + MAX_GATHER_MS);
    };
    /** 把一条消息的内容记进条目 */
    const addPart = (item, part) => {
        item.parts.push(part);
        mergeAttachments(item.files, part.files);
        if (!item.messageIds.includes(part.messageId))
            item.messageIds.push(part.messageId);
    };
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
    /** 改了数据：落盘（失败只记日志）并通知 */
    const commit = () => {
        void persist().catch(() => undefined);
        emit();
    };
    const idleConnection = () => (creds() ? 'connecting' : 'no-credentials');
    /** 上报连接状态给 Fynvra（只在变化时发送，error 不带密钥且 ≤ 500 字符） */
    const reportStatus = () => {
        if (stopped)
            return;
        const current = link ? connection : idleConnection();
        const connected = current === 'connected';
        const error = connected
            ? undefined
            : current === 'no-credentials'
                ? '未配置 App ID 和 App Secret'
                : connectionError
                    ? safe(connectionError).slice(0, STATUS_ERROR_MAX)
                    : undefined;
        const payload = { connected, ...(error ? { error } : {}) };
        const key = JSON.stringify(payload);
        if (key === lastStatusKey)
            return;
        lastStatusKey = key;
        void api.bots.status(payload).catch((err) => {
            warn(`上报连接状态失败：${errorMessage(err)}`);
        });
    };
    const setConnection = (next) => {
        if (connection === next)
            return;
        connection = next;
        reportStatus();
        emit();
    };
    // ---------- 群名与发消息 ----------
    const resolveChatTitle = async (c, chatId, chatType, senderLabel) => {
        if (chatType === 'p2p')
            return `私聊 · ${senderLabel}`.slice(0, FIELD_ID_MAX);
        const cached = chatTitles.get(chatId);
        if (cached)
            return cached;
        if (!titleFetched.has(chatId)) {
            titleFetched.add(chatId);
            const name = await deps.feishu.chatName(c, chatId);
            if (name) {
                const clipped = name.slice(0, FIELD_ID_MAX);
                chatTitles.set(chatId, clipped);
                return clipped;
            }
        }
        return chatFallbackTitle('group', chatId).slice(0, FIELD_ID_MAX);
    };
    /** 发送回复到飞书（超长按换行分段，引用失败时改为直接发到会话，记录机器人消息 id） */
    const sendReply = async (chatId, replyToId, text) => {
        const c = creds();
        if (!c || text.trim() === '')
            return;
        const chunks = splitTextMessage(text).filter((chunk) => chunk.trim() !== '');
        let targetReplyId = replyToId;
        let sentAny = false;
        try {
            for (const chunk of chunks) {
                let sent;
                if (targetReplyId) {
                    try {
                        sent = await deps.feishu.reply(c, targetReplyId, chunk);
                    }
                    catch (error) {
                        // 原消息可能被撤回：改为直接发到会话，后续分段不再尝试引用回复
                        warn(`引用回复失败，改为直接发送到会话（${chatId}）：${errorMessage(error)}`);
                        targetReplyId = undefined;
                        sent = await deps.feishu.send(c, chatId, chunk);
                    }
                }
                else {
                    sent = await deps.feishu.send(c, chatId, chunk);
                }
                data.botMessageIds = [...data.botMessageIds, sent.messageId].slice(-MAX_BOT_MESSAGES);
                sentAny = true;
            }
        }
        finally {
            if (sentAny)
                commit();
        }
    };
    const sendReplySafe = (chatId, replyToId, text) => {
        const job = replyTail
            .then(async () => {
            if (stopped || text.trim() === '')
                return;
            await sendReply(chatId, replyToId, text);
        })
            .catch((error) => {
            warn(`发送回复失败（${chatId}）：${errorMessage(error)}`);
        });
        replyTail = job;
        return job;
    };
    const handleBotReply = (chatId, replyToMessageId, text) => {
        replyTail = replyTail
            .then(async () => {
            try {
                if (!stopped && text.trim() !== '') {
                    await sendReply(chatId, replyToMessageId, text);
                }
            }
            catch (error) {
                warn(`发送回复失败（${chatId}）：${errorMessage(error)}`);
            }
            finally {
                if (replyToMessageId) {
                    const key = attachmentKey(chatId, replyToMessageId);
                    const paths = pendingAttachments.get(key);
                    if (paths) {
                        pendingAttachments.delete(key);
                        await removeFiles(paths);
                    }
                }
            }
        })
            .catch(() => undefined);
    };
    // ---------- 投递给 Fynvra（bots.inbound） ----------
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
    const removeQueueItem = (chatId, queue, item) => {
        const at = queue.indexOf(item);
        if (at >= 0)
            queue.splice(at, 1);
        if (queue.length === 0 && queues.get(chatId) === queue)
            queues.delete(chatId);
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
            // 60 秒没等到后一条：用占位正文投递（renderBody 里补）
            if (item.awaiting)
                item.awaiting = false;
            item.started = true;
            const c = creds();
            if (!c) {
                removeQueueItem(chatId, queue, item);
                discardFiles([item]);
                return;
            }
            if (!item.read)
                item.read = await readContext(c, item);
            if (!item.downloaded) {
                item.downloaded = await downloadAttachments({
                    dataDir: api.dataDir,
                    creds: c,
                    feishu: deps.feishu,
                    refs: item.files.refs,
                    warn,
                });
            }
            // 下载期间条目被丢弃（服务停止等）：文件随之删除
            if (stopped || !queues.get(chatId)?.includes(item)) {
                discardFiles([item]);
                return;
            }
            const chatTitle = await resolveChatTitle(c, chatId, item.chatType, item.sender);
            if (stopped || !queues.get(chatId)?.includes(item)) {
                discardFiles([item]);
                return;
            }
            const downloaded = item.downloaded;
            const rejectedNote = rejectionSummary([...item.files.rejected, ...downloaded.rejected]);
            // 投给核心的 text 必须小于 64 KiB，超出时依次截短合并转发、引用、@ 之前的消息
            const { text } = fitBytes((cut) => {
                const body = joinBody(renderBody(item.parts, item.read, cut));
                return { text: [body, rejectedNote].filter(Boolean).join('\n') };
            });
            removeQueueItem(chatId, queue, item);
            const safeChatId = chatId.slice(0, FIELD_ID_MAX);
            const messageId = item.replyTo.slice(0, FIELD_ID_MAX);
            try {
                const result = await api.bots.inbound({
                    chatId: safeChatId,
                    chatType: item.chatType,
                    chatTitle,
                    sender: { id: item.fromId.slice(0, FIELD_ID_MAX), label: item.sender.slice(0, FIELD_ID_MAX) },
                    messageId,
                    text,
                    ...(downloaded.attachments.length > 0 ? { attachments: downloaded.attachments } : {}),
                });
                if (result.accepted) {
                    if (downloaded.paths.length > 0) {
                        pendingAttachments.set(attachmentKey(safeChatId, messageId), downloaded.paths);
                    }
                    return;
                }
                discardFiles([item]);
                if (result.reason === 'no-workspace') {
                    await sendReplySafe(chatId, item.replyTo, BOT_REPLIES.noWorkspace);
                }
                else if (result.reason === 'queue-full') {
                    await sendReplySafe(chatId, item.replyTo, BOT_REPLIES.queueFull);
                }
            }
            catch (error) {
                discardFiles([item]);
                warn(`投递消息失败：${errorMessage(error)}`);
            }
        }
        catch (error) {
            discardFiles([item]);
            removeQueueItem(chatId, queue, item);
            warn(`投递消息失败：${errorMessage(error)}`);
        }
        finally {
            pumping.delete(chatId);
            if (!stopped && (queues.get(chatId)?.length ?? 0) > 0)
                scheduleChat(chatId, 0);
        }
    };
    /**
     * 投递前读：本条及并入消息引用的消息（FS1）、话题第一条（FS2）、条目里的合并转发（FS3）。
     * 每次读最多等 5 秒；读不到只写原因，照常投递。引用里的图片和文件并入 item.files，和本条的一起计上限。
     */
    const readContext = async (c, item) => {
        const botOpenId = data.bot?.openId ?? '';
        const read = { roots: [], quotes: [], records: {} };
        const fetch = async (id, what) => {
            try {
                const items = await withTimeout(deps.feishu.getMessage(c, id, READ_TIMEOUT_MS), READ_TIMEOUT_MS);
                const message = items.find((m) => m.messageId === id);
                if (!message)
                    throw new FeishuApiError('api', 'messages/get: message not in response');
                if (message.deleted)
                    throw new FeishuApiError('api', 'messages/get: deleted', 230110);
                return { items, message };
            }
            catch (error) {
                warn(`读取${what}失败：${errorMessage(error)}`);
                return { error: readFailure(error) };
            }
        };
        const author = (m) => m.senderType !== 'app'
            ? memberLabel(m.senderId || m.messageId)
            : m.senderId === data.appId || isBotMessage(m.messageId)
                ? '机器人（你之前发的回复）'
                : '其他机器人';
        const own = item.parts.filter((p) => !p.pre);
        const quoteIds = [...new Set(own.flatMap((p) => (p.parentId ? [p.parentId] : [])))];
        const rootIds = [
            ...new Set(own.flatMap((p) => (p.rootId && p.rootId !== p.parentId ? [p.rootId] : []))),
        ].filter((id) => !quoteIds.includes(id));
        for (const id of rootIds) {
            const got = await fetch(id, '话题的第一条消息');
            if (!('message' in got)) {
                read.roots.push({ error: got.error });
                continue;
            }
            // 只读文字，不下载附件
            read.roots.push({ author: author(got.message), text: parseMessage(got.message, botOpenId)?.text ?? '' });
        }
        for (const id of quoteIds) {
            const got = await fetch(id, '引用的消息');
            if (!('message' in got)) {
                read.quotes.push({ error: got.error });
                continue;
            }
            const parsed = parseMessage(got.message, botOpenId);
            const quote = { author: author(got.message), text: parsed?.text ?? '' };
            if (parsed?.forward) {
                // 引用的是合并转发：不写原作者，正文是聊天记录
                quote.author = `${quote.author}（转发的消息）`;
                quote.text = forwardRecord(got.items, id, botOpenId);
                quote.record = true;
            }
            if (parsed) {
                mergeAttachments(item.files, {
                    refs: parsed.files.refs,
                    rejected: parsed.files.rejected.map((r) => r.reason === 'unsupported' ? { ...r, name: `引用的消息里的${r.name}` } : r),
                });
            }
            read.quotes.push(quote);
        }
        for (const part of item.parts.filter((p) => p.forward)) {
            const got = await fetch(part.messageId, '合并转发的聊天记录');
            read.records[part.messageId] =
                'message' in got
                    ? forwardRecord(got.items, part.messageId, botOpenId)
                    : `合并转发的聊天记录没能读取（${got.error}）`;
        }
        return read;
    };
    /** 机器人发过的消息（判断「回复机器人」） */
    const isBotMessage = (id) => id !== undefined && data.botMessageIds.includes(id);
    const handleMessage = (event) => {
        if (event.senderType !== 'user')
            return; // 机器人和应用发的消息不处理
        // 长连接可能重推同一条事件
        if (seenMessages.has(event.messageId))
            return;
        seenMessages.add(event.messageId);
        if (seenMessages.size > SEEN_MESSAGES_MAX) {
            const oldest = seenMessages.values().next().value;
            if (oldest !== undefined)
                seenMessages.delete(oldest);
        }
        const bot = data.bot;
        if (!bot)
            return;
        const chatId = event.chatId;
        const p2p = event.chatType === 'p2p';
        const parsed = parseMessage(event, bot.openId);
        if (!parsed)
            return;
        const fromId = event.senderOpenId;
        const messageId = event.messageId;
        const text = parsed.text;
        const files = parsed.files;
        const attachments = parsed.hasFiles;
        const forward = parsed.forward === true;
        const time = event.createTime;
        const queue = queues.get(chatId) ?? [];
        pruneContext(chatId, time);
        // 这个人还没开始投递的最新条目（已开始下载或投递的不再并入）
        const open = [...queue].reverse().find((item) => item.fromId === fromId && !item.started);
        // 群里的空 @ 也往下走：可能引用了消息，或 @ 前发过内容（Q1 / Q2 / R3）
        if (!text && !attachments && !forward && !(parsed.mentioned && !p2p))
            return;
        // 引用回复（parent_id）或话题（root_id）指向机器人发过的消息
        const repliedId = [event.parentId, event.rootId].find(isBotMessage);
        const body = repliedId !== undefined || p2p || parsed.mentioned ? text : null;
        const caption = text;
        /** 这条消息给条目贡献的内容（引用和话题在投递前读） */
        const partOf = (content) => ({
            messageId,
            text: content.slice(0, ITEM_TEXT_MAX),
            files,
            hasFiles: attachments,
            ...(forward ? { forward: true } : {}),
            ...(event.parentId ? { parentId: event.parentId } : {}),
            ...(event.rootId ? { rootId: event.rootId } : {}),
        });
        /** 把这条消息并入已有条目，重新计算投递时间 */
        const mergeInto = (item, content) => {
            addPart(item, partOf(content));
            item.lastDate = time;
            scheduleReady(item);
            scheduleChat(chatId, 0);
        };
        /** 并入的后一条：标明来源（插件生成的说明，用户原文接在后面） */
        const after = (content) => content || forward
            ? `（以下是该用户在 @ 后发的消息）${content ? `\n${content}` : ''}`
            : attachments
                ? '（该用户在 @ 后发的附件已并入本条）'
                : '';
        const enqueue = (item) => {
            queue.push(item);
            if (queue.length > MAX_QUEUE_PER_GROUP) {
                discardFiles(queue.splice(0, queue.length - MAX_QUEUE_PER_GROUP));
            }
            queues.set(chatId, queue);
            scheduleChat(chatId, 0);
        };
        const newItem = () => ({
            chatId,
            chatType: event.chatType,
            fromId,
            sender: memberLabel(fromId),
            messageIds: [],
            replyTo: messageId,
            parts: [],
            files: { refs: [], rejected: [] },
            lastDate: time,
            readyAt: now(),
            createdAt: now(),
        });
        // 私聊：同一人还没投递的条目在等（有附件 3 秒、纯文字 8 秒，总共最多 30 秒），连续发的都并进去
        if (p2p && open && !open.awaiting) {
            mergeInto(open, body ?? '');
            return;
        }
        // R3：等待中的空 @ 收到同一人的下一条，并入后按正常节奏投递
        if (open?.awaiting && now() < open.readyAt) {
            const content = after(body ?? caption);
            if (!content && !event.parentId) {
                addPart(open, partOf('')); // 又一个空 @：继续等
                return;
            }
            open.awaiting = false;
            mergeInto(open, content);
            return;
        }
        if (body === null) {
            // 普通群消息
            if (open && !open.awaiting && (attachments || caption || forward)) {
                // R4 / Q3：还没投递的条目在等，同一人接着发的文字和附件一起并入
                mergeInto(open, after(caption));
                return;
            }
            // 其余只暂存在内存里，等这个人自己的 @ 或回复来取
            bufferMessage(chatId, fromId, {
                messageId,
                date: time,
                text: caption.slice(0, ITEM_TEXT_MAX),
                files,
                hasFiles: attachments,
                ...(forward ? { forward: true } : {}),
            });
            return;
        }
        if (open && !open.awaiting && time - open.lastDate <= DEBOUNCE_MS) {
            // 同一人 3 秒内连续发的合成一条
            mergeInto(open, body);
            return;
        }
        enqueue(createItem(body));
        /** 新条目；Q2：并入同一人前 60 秒内缓冲的全部消息（文字和附件）；被引用的那条不再作为「@ 之前的消息」重复出现 */
        function createItem(content) {
            const item = newItem();
            const earlier = bufferedBefore(chatId, fromId, time);
            for (const m of earlier) {
                if (m.messageId === event.parentId)
                    continue;
                addPart(item, {
                    messageId: m.messageId,
                    text: m.text,
                    files: m.hasFiles ? m.files : { refs: [], rejected: [] },
                    hasFiles: m.hasFiles,
                    pre: true,
                    ...(m.forward ? { forward: true } : {}),
                });
            }
            unbuffer(chatId, fromId, earlier);
            addPart(item, partOf(content));
            const hasContent = item.parts.some((p) => p.text || p.hasFiles || p.forward || (!p.pre && p.parentId));
            if (!hasContent) {
                // R3：前后都没有内容，等这个人的后一条
                item.awaiting = true;
                item.readyAt = now() + CONTEXT_WINDOW_MS;
            }
            else {
                scheduleReady(item);
            }
            return item;
        }
    };
    /** FS4：消息撤回。缓冲里的删掉；还没开始投递的条目去掉这条的内容，空了整条丢弃；已开始投递的不管 */
    const handleRecalled = (chatId, messageId) => {
        const senders = buffers.get(chatId);
        for (const [fromId, list] of senders ?? []) {
            const left = list.filter((m) => m.messageId !== messageId);
            if (left.length === list.length)
                continue;
            if (left.length > 0)
                senders?.set(fromId, left);
            else
                senders?.delete(fromId);
        }
        const queue = queues.get(chatId);
        if (!queue)
            return;
        for (const item of [...queue]) {
            if (item.started || !item.messageIds.includes(messageId))
                continue;
            item.parts = item.parts.filter((p) => p.messageId !== messageId);
            item.messageIds = item.messageIds.filter((id) => id !== messageId);
            const own = item.parts.filter((p) => !p.pre);
            if (own.length === 0) {
                // 只剩 @ 之前的上下文（或什么都没剩）：整条丢弃
                queue.splice(queue.indexOf(item), 1);
                discardFiles([item]);
                continue;
            }
            if (item.replyTo === messageId)
                item.replyTo = own[0]?.messageId ?? item.replyTo;
            item.files = { refs: [], rejected: [] };
            for (const part of item.parts)
                mergeAttachments(item.files, part.files);
        }
        if (queue.length === 0)
            queues.delete(chatId);
    };
    // ---------- 长连接 ----------
    const markConnected = () => {
        connectionError = undefined;
        setConnection('connected');
        reportStatus();
        emit();
    };
    const markFailed = (error) => {
        const kind = error instanceof FeishuApiError ? error.kind : 'network';
        const detail = safe(errorMessage(error));
        connectionError = CONNECTION_ERROR_TEXT[kind] ?? `飞书接口出错：${detail}`;
        warn(`连接飞书失败：${detail}`);
        setConnection(connectionOf(kind));
        reportStatus();
        emit();
        return kind;
    };
    /** 先用 bot/v3/info 验证凭证并取机器人信息，再建长连接；长连接自己重连，放弃时过一会儿整个重来 */
    const connectLoop = async (signal) => {
        const c = creds();
        if (!c)
            return;
        let delay = 0;
        setConnection('connecting');
        while (!signal.aborted) {
            try {
                data.bot = await deps.feishu.botInfo(c);
                commit();
                if (signal.aborted)
                    break;
                const events = await deps.feishu.connect(c, {
                    onMessage: (event) => {
                        if (!signal.aborted)
                            handleMessage(event);
                    },
                    onRecalled: (chatId, messageId) => {
                        if (!signal.aborted)
                            handleRecalled(chatId, messageId);
                    },
                }, {
                    onReady: () => {
                        if (!signal.aborted)
                            markConnected();
                    },
                    onReconnected: () => {
                        if (!signal.aborted)
                            markConnected();
                    },
                    onReconnecting: () => {
                        if (!signal.aborted)
                            setConnection('connecting');
                    },
                    onError: (error) => {
                        if (signal.aborted)
                            return;
                        if (markFailed(error) === 'unauthorized')
                            return;
                        void wait(BACKOFF_MAX_MS, signal).then(() => {
                            if (!signal.aborted)
                                void restartLink();
                        });
                    },
                });
                const current = link;
                if (signal.aborted || !current || current.controller.signal !== signal) {
                    events.close();
                    break;
                }
                current.events = events;
                return;
            }
            catch (error) {
                if (signal.aborted)
                    break;
                if (markFailed(error) === 'unauthorized')
                    break; // 凭证不对，等用户重新填
                delay = delay === 0 ? BACKOFF_START_MS : Math.min(delay * 2, BACKOFF_MAX_MS);
                await wait(delay, signal);
            }
        }
    };
    const startLink = () => {
        if (link || stopped || !creds())
            return;
        const controller = new AbortController();
        const current = { controller, done: Promise.resolve() };
        link = current;
        current.done = connectLoop(controller.signal).catch((error) => warn(`连接意外退出：${errorMessage(error)}`));
    };
    const stopLink = async () => {
        const current = link;
        if (!current)
            return;
        link = undefined;
        current.controller.abort();
        await current.done;
        current.events?.close();
    };
    const restartLink = async () => {
        await stopLink();
        startLink();
    };
    // ---------- 对外接口 ----------
    const view = () => ({
        connection: link ? connection : idleConnection(),
        ...(connectionError ? { connectionError } : {}),
        ...(data.appId ? { appId: data.appId } : {}),
        ...(data.appSecret ? { secretMasked: maskSecret(data.appSecret) } : {}),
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
        // 没人再说话的群：缓冲过期即删
        for (const chatId of buffers.keys())
            pruneContext(chatId, now());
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
                data = emptyFeishuData();
            }
            // 上次运行残留的附件（崩溃、停止时未删）：文件 mtime 是真实时间，用 Date.now
            void cleanupStaleAttachments(api.dataDir, Date.now());
            connection = idleConnection();
            reportStatus();
            unsubscribes.push(api.on('bots.reply', (payload) => {
                const record = asRecord(payload);
                if (!record || typeof record.chatId !== 'string' || typeof record.text !== 'string')
                    return;
                const replyToMessageId = typeof record.replyToMessageId === 'string' ? record.replyToMessageId : undefined;
                handleBotReply(record.chatId, replyToMessageId, record.text);
            }));
            maintenanceTimer = setInterval(() => void maintain(), MAINTENANCE_INTERVAL_MS);
            maintenanceTimer.unref?.();
            startLink();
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
            for (const paths of pendingAttachments.values())
                void removeFiles(paths);
            pendingAttachments.clear();
            buffers.clear();
            for (const off of unsubscribes.splice(0))
                off();
            await stopLink();
            await replyTail;
            await lastWrite;
        },
        getState: view,
        async setCredentials(input) {
            if (input === null) {
                await stopLink();
                try {
                    await api.secrets.set(SECRET_KEY, null);
                }
                catch (error) {
                    return { ok: false, error: safe(`清除 App Secret 失败：${errorMessage(error)}`) };
                }
                delete data.appSecret;
                delete data.appId;
                delete data.bot;
                connectionError = undefined;
                connection = idleConnection();
                reportStatus();
                await persist().catch(() => undefined);
                emit();
                return { ok: true };
            }
            const { appId } = input;
            // 留空表示沿用已保存的 Secret（设置页不回显）
            const appSecret = input.appSecret ?? data.appSecret;
            if (!APP_ID_PATTERN.test(appId)) {
                return { ok: false, error: 'App ID 格式不对：应为 cli_ 加 16 位字母数字' };
            }
            if (!appSecret)
                return { ok: false, error: '请填写 App Secret' };
            if (!APP_SECRET_PATTERN.test(appSecret))
                return { ok: false, error: 'App Secret 格式不对' };
            const hide = (text) => redactSecrets(text, [appSecret, data.appSecret]);
            let bot;
            try {
                bot = await deps.feishu.botInfo({ appId, appSecret });
            }
            catch (error) {
                const kind = error instanceof FeishuApiError ? error.kind : 'network';
                const detail = hide(errorMessage(error));
                api.log('warn', `验证飞书凭证失败：${detail}`);
                return {
                    ok: false,
                    error: kind === 'network'
                        ? '连不上飞书：检查网络，或「设置 → 通用 → 网络代理」'
                        : (CONNECTION_ERROR_TEXT[kind] ?? `飞书接口出错：${detail}`),
                };
            }
            await stopLink();
            try {
                await api.secrets.set(SECRET_KEY, appSecret);
            }
            catch (error) {
                return { ok: false, error: hide(`保存 App Secret 失败：${errorMessage(error)}`) };
            }
            data.appId = appId;
            data.appSecret = appSecret;
            data.bot = bot;
            connectionError = undefined;
            connection = idleConnection();
            const saved = await saveOrError();
            if (!saved.ok)
                return saved;
            startLink();
            reportStatus();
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

// 消息识别辅助函数：识别 /bug 命令与 @本机器人（纯函数）。
import { asRecord } from './util.js';
/** `/bug` 或 `/bug@<本 bot>` 开头时返回去掉命令后的正文；不是命令或 @ 了别的 bot 返回 null */
export function parseBugCommand(text, botUsername) {
    const match = /^\/bug(?:@([A-Za-z0-9_]+))?(?=\s|$)/i.exec(text.trimStart());
    if (!match)
        return null;
    if (match[1] !== undefined && match[1].toLowerCase() !== botUsername.toLowerCase())
        return null;
    return text.trimStart().slice(match[0].length).trim();
}
/**
 * 消息里 @ 了本 bot（mention entity，按 UTF-16 offset/length 截取，不区分大小写）时，
 * 返回去掉这些 @ 片段后的正文；没有 @ 本 bot 返回 null。entities 来自外部，按 unknown 收窄。
 */
export function parseBotMention(text, entities, botUsername) {
    if (!Array.isArray(entities))
        return null;
    const target = `@${botUsername}`.toLowerCase();
    const spans = [];
    for (const raw of entities) {
        const entity = asRecord(raw);
        if (entity?.type !== 'mention')
            continue;
        const { offset, length } = entity;
        if (!Number.isInteger(offset) || !Number.isInteger(length))
            continue;
        const start = offset;
        const end = start + length;
        if (start < 0 || end > text.length)
            continue;
        if (text.slice(start, end).toLowerCase() === target)
            spans.push({ offset: start, length: end - start });
    }
    if (spans.length === 0)
        return null;
    // 从后往前删，前面的 offset 不受影响
    let body = text;
    for (const span of spans.sort((a, b) => b.offset - a.offset)) {
        let end = span.offset + span.length;
        // 去掉句中 @ 后左右都是空格时只留一个，其他位置的空格不动
        if (body[span.offset - 1] === ' ' && body[end] === ' ')
            end += 1;
        body = body.slice(0, span.offset) + body.slice(end);
    }
    return body.trim();
}

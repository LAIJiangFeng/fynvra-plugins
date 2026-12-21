// Fynvra 插件作者用的宿主 API 类型（ARCHITECTURE §7.12「Fynvra 插件」）。
// 插件入口（清单的 host.main，ESM）导出 activate(api)，可选 deactivate()；api 的每个方法经 RPC 交给 Main 处理，
// Main 按清单权限检查。本文件只有类型，插件仓库可整份照抄。

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** workspaces.list() 的一项；不含路径 */
export interface PluginWorkspace {
  id: string;
  name: string;
  /** 是否 git 工作区 */
  git: boolean;
}

/** net.proxyEnv() 的结果：只有这三个键，没有代理时缺省 */
export interface PluginProxyEnv {
  HTTP_PROXY?: string;
  HTTPS_PROXY?: string;
  NO_PROXY?: string;
}

export type Unsubscribe = () => void;

/**
 * bots.inbound 的一个附件：插件先把文件写到 `${api.dataDir}/attachments/<file>`。
 * file 只允许 `[A-Za-z0-9._-]`、≤ 128 字符、不含 `..`；name 是显示用的原始文件名（≤ 200 字符，核心去掉路径与控制字符，取它的扩展名判断文档格式）
 */
export interface ChannelAttachment {
  file: string;
  name: string;
}

/** 被拒的附件：不支持的格式 / 没有文字 / 读不了（含不存在、符号链接、目录）/ 超过输入框的上限 */
export interface ChannelAttachmentRejection {
  name: string;
  reason: 'unsupported' | 'empty' | 'unreadable' | 'size';
}

/**
 * bots.inbound 的入参：一条群 / 私聊消息。chatId、messageId、sender.id 各 1–200 字符，chatTitle、sender.label ≤ 200 字符；
 * text ≤ 64 KB，没有附件时须非空；attachments 见 {@link ChannelAttachment}（最多 20 个，文件写在 `${api.dataDir}/attachments/`，
 * 在收到这条消息的 bots.reply 之前不要删）
 */
export interface BotInboundMessage {
  chatId: string;
  chatType: 'group' | 'p2p';
  chatTitle: string;
  sender: { id: string; label: string };
  messageId: string;
  text: string;
  attachments?: ChannelAttachment[];
}

/**
 * bots.inbound 的结果：accepted 为 true 时已排队，稍后经事件 bots.reply 回复；否则 reason 说明原因：
 * candidate（群还没被允许，已记为候选）、inactive（群已停用）、no-workspace（处理这条消息的 Bot 没有可用的工作区）、queue-full（排队已满 50 条）
 */
export interface BotInboundResult {
  accepted: boolean;
  reason?: 'candidate' | 'inactive' | 'no-workspace' | 'queue-full';
}

/** 事件 `bots.reply`：Bot 对本插件某个群或私聊的回复（开头带「【Bot 名】」，已过出站过滤）；只推给该群所属的插件 */
export interface BotReplyEvent {
  chatId: string;
  replyToMessageId?: string;
  text: string;
}

export interface FynvraPluginApi {
  /** 本插件 id（市场 id） */
  readonly pluginId: string;
  /** 本插件私有数据目录的绝对路径；bots.inbound 的附件写在其下的 `attachments/`（插件自建、自己清理） */
  readonly dataDir: string;
  /** 写进 Fynvra 日志（前缀 `[plugin:<id>]`，每秒最多 100 行，输出前抹掉本插件的密钥）；不等待结果 */
  log(level: PluginLogLevel, message: string): void;
  /** 私有 JSON 存储（≤ 5 MB，原子写）；没写过时 read 返回 null */
  storage: {
    read<T = unknown>(): Promise<T | null>;
    write(value: unknown): Promise<void>;
  };
  /** 按插件隔离的密钥；key `[A-Za-z0-9_.-]{1,64}`，value ≤ 4 KB，null 删除 */
  secrets: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string | null): Promise<void>;
  };
  /** 桌面通知（需要 notifications 权限；遵守通知总开关与提示音） */
  notify(input: { title: string; body: string }): Promise<void>;
  net: {
    /** 当前的代理环境变量（需要 network 权限）；插件进程本身不带代理变量 */
    proxyEnv(): Promise<PluginProxyEnv>;
  };
  workspaces: {
    /** 已挂入的工作区（需要 workspaces 权限），不含路径 */
    list(): Promise<PluginWorkspace[]>;
  };
  /** 连接器 API（全部需要 bot 权限）：插件只收发消息，群消息由 Fynvra 按点名或默认 Bot 交给对应的 Bot 处理 */
  bots: {
    /** 交一条群 / 私聊消息；立即返回，处理完经事件 `bots.reply`（{@link BotReplyEvent}）回复 */
    inbound(input: BotInboundMessage): Promise<BotInboundResult>;
    /** 上报连接状态（只给界面显示，记在内存里）；error ≤ 500 字符 */
    status(input: { connected: boolean; error?: string }): Promise<void>;
  };
  ui: {
    /**
     * 声明式设置页（需要 ui 权限）：整份替换本插件的设置页，Main 校验不通过时 reject。
     * 形状见 UI 描述 v1（`src/shared/types/appPluginUi.ts` 的 PluginUi）。用户操作经
     * `handle('ui.action', ({ action, itemKey?, values }) => ...)` 送达，返回 `{ ok: false, error }` 表示失败
     */
    render(schema: unknown): Promise<void>;
  };
  /** 旧数据迁移：只对官方 Telegram 插件（com.fynvra.telegram）开放，其他插件调用会被拒绝（method not allowed） */
  legacy: {
    /** 旧内置版 telegram.json 的原始对象（含明文 token，字段由插件自行收窄）；文件不存在时为 null */
    telegramData(): Promise<unknown | null>;
    /** 把文件改名为 telegram.json.migrated-<epoch ms> 留底；幂等 */
    telegramMigrated(): Promise<void>;
  };
  /** 订阅宿主事件（如 bots.reply）；返回取消订阅 */
  on(event: string, handler: (payload: unknown) => void): Unsubscribe;
  /** 处理宿主发来的调用（如 H2 的 ui.action）；同名再注册覆盖；处理函数抛错时只把 message 传回 */
  handle(name: string, handler: (args: unknown) => unknown): Unsubscribe;
}

/** 插件入口模块的形状 */
export interface FynvraPluginModule {
  activate(api: FynvraPluginApi): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

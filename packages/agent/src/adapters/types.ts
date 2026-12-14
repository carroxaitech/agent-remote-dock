/**
 * 多 Agent 核心适配器接口（Agent Remote Dock v2.0）：
 * 所有底层 Agent（Claude Code / Antigravity CLI `agy` / 未来扩展引擎）的差异均收敛在此契约内，
 * 上层控制端（Web PWA / 飞书 / Telegram / 守护进程）只消费统一协议与 capabilities。
 */
import type { AgentCapabilities, AgentKind, Decision, DecisionAnswer } from "@carroxdock/shared";
import type { DockConfig } from "../config";
import type { LoadedProduct } from "../product";
import type { TranscriptReader } from "../session/jsonl-reader";
import type { ToolFormat } from "../session/tool-format";

export interface SessionLaunchOverrides {
  /** 会话级 Claude settings.json 路径（供外部多模型启动器如 carrox-switch 传入） */
  settingsPath?: string;
  /** 会话级模型名覆盖（agy 传 --model，claude 传 --model） */
  model?: string;
  /** 会话级 .env 文件路径（注入该会话子进程的环境变量，如 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL / 代理） */
  envFile?: string;
  /** 会话级窗口标题覆盖 */
  windowTitle?: string;
}

export interface AdapterPrepareContext {
  home: string;
  sessionId: string;
  cwd: string;
  continueLast: boolean;
  config: DockConfig;
  product: LoadedProduct | null;
  hookPort: number;
  hookToken: string;
  hookBaseUrl: string;
  baseEnv: Record<string, string | undefined>;
  overrides?: SessionLaunchOverrides;
}

export interface PreparedLaunch {
  argv: string[];
  env: Record<string, string>;
  nativeSessionId?: string;
  /** 已按产品策略清理继承的代理；禁止公共启动层再次自动注入。 */
  clearProxyEnv?: boolean;
  cleanup: () => void;
}

/** 纯本地直启（无守护托管、在独立终端窗口直接运行）上下文 */
export interface DirectLaunchContext {
  cfg: DockConfig;
  home: string;
  cwd: string;
  continueLast: boolean;
}

export interface DirectLaunch {
  cmd: string[];
  args: string[];
  /** Claude profile 临时 settings 文件（窗口退出后由启动器删除） */
  tempSettingsPath?: string;
  clearProxyEnv?: boolean;
}

export interface NormalizedHookResult {
  event: string;
  body: Record<string, unknown>;
  /** 非阻塞工具提问（如 agy 的 ask_question）：由宿主通过 local decision 弹出卡片 */
  openLocalDecision?: {
    toolUseId: string;
    decision: Omit<Decision, "decisionId" | "createdAt" | "canAllowSession">;
  };
  /** 工具完成时关闭对应的 local decision（电脑端先答时自然收口） */
  closeLocalDecisionToolId?: string;
}

export type QuestionAnswer = Extract<DecisionAnswer, { action: "answer" }>;
export interface QuestionStep {
  questions: NonNullable<Decision["questions"]>;
  index: number;
  /** 已经在终端确认换页的答案，用于最终复核。 */
  previous: QuestionAnswer;
  /** 已发本页提交键，允许迟到的下一页补确认。 */
  submitted: () => void;
}

export interface DecisionPtyContext {
  step?: QuestionStep;
  writePty: (data: string) => void;
  getScreenText: () => Promise<string>;
  getApplicationCursorKeys: () => boolean;
}

export interface TrustSelectionStep {
  /** 是否已在期望选项上（可直接回车） */
  shouldEnter: boolean;
  /** 不在目标选项上时应按的方向键；undefined 表示无法识别当前高亮 */
  moveKey?: "up" | "down";
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly capabilities: AgentCapabilities;

  /** 环境检查：返回 null 表示可用，否则返回中文错误说明 */
  checkBinary(cfg: DockConfig): string | null;

  /** 诊断用：解析版本与路径信息 */
  inspectBinary(cfg: DockConfig): { ok: boolean; path?: string; version?: string; error?: string };

  /** 准备单次会话的启动参数、环境变量与钩子/MCP 挂载 */
  prepareSession(ctx: AdapterPrepareContext): PreparedLaunch;

  /** 纯本地直启命令构建（二进制解析+参数组装）；失败抛错（错误对象可带 code 属性供启动器映射） */
  buildDirectLaunch?(ctx: DirectLaunchContext): DirectLaunch;

  /** 创建对应原生对话日志的增量读取器 */
  createTranscriptReader(path: string): TranscriptReader;

  /** 归一化钩子事件载荷，屏蔽不同 Agent 的字段与事件名差异 */
  normalizeHookEvent(event: string, body: Record<string, unknown>): NormalizedHookResult;

  /** 当用户从手机/飞书/TG 回答走终端驱动的 local decision（如 agy ask_question）时执行 */
  driveLocalDecision?: (
    decision: Decision,
    answer: DecisionAnswer,
    ctx: DecisionPtyContext,
  ) => Promise<{ ok: boolean; error?: string }>;

  /** 支持逐题驱动的内核：仅把识别出的当前页同步到卡片，未知界面返回 undefined。 */
  questionPage?: (screen: string, questions: QuestionStep["questions"]) => number | undefined;

  /** 内核提供真实回答时，校验最终落定内容，不能把电脑抢答归给远端。 */
  matchesSettlement?: (questions: NonNullable<Decision["questions"]>, answer: Extract<DecisionAnswer, { action: "answer" }>, actual: unknown[]) => boolean;

  /** 工具调用人类可读格式化 */
  formatTool(name: unknown, input: unknown, cwd?: string): ToolFormat;

  /** 判断是否为写入类工具并提取绝对路径（供 ArtifactTracker 跨目录追踪） */
  extractWrittenFile(toolName: string, toolInput: unknown): { path: string; action: "created" | "modified" } | null;

  /** 清理嵌套会话标记环境变量 */
  nestedEnvKeys(): readonly string[];

  /** 启动阶段信任目录对话框的选项定位逻辑 */
  selectTrustStep(yes: boolean, screenText: string): TrustSelectionStep;

  /** 远程文本发送时回车前等待毫秒数（按文本长度）；未提供时用通用默认（普通 80ms、斜杠 200ms） */
  submitSettleDelay?(textLength: number): number;
}

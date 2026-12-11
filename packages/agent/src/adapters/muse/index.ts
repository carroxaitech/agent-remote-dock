import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DockConfig } from "../../config";
import { log } from "../../log";
import { removeSessionRun } from "../../session/plugin";
import type { AdapterPrepareContext, AgentAdapter, DirectLaunchContext, NormalizedHookResult, PreparedLaunch, TrustSelectionStep } from "../types";
import { buildMuseSessionConfig } from "./muse-config";
import { driveMuseQuestionDecision } from "./muse-decisions";
import { formatMuseTool, extractMuseWrittenFile } from "./muse-tool-format";
import { MUSE_INSTALL_HINT, MuseNotFoundError, resolveMuse } from "./muse-path";
import { MuseTranscriptReader } from "./muse-transcript";

export const MUSE_NESTED_ENV = ["MUSE_SESSION_ID", "MUSE_THREAD_ID"] as const;

/** 内部记账工具（如 submit_reminder_decision）：其 Hook 事件不进时间线 */
const INTERNAL_TOOLS = new Set(["submit_reminder_decision"]);

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** 组装 muse 参数：恒带 --yolo（关审批+沙箱并信任工作区，与 claude/agy 恒带 --dangerously-skip-permissions 对齐；--yolo 已含关沙箱，不再单带 --disable-sandbox）；续接仅在工作区有历史时用 resume --last */
export function buildMuseArgs(opts: {
  museCmd: string[];
  continueLast: boolean;
  workspaceHasHistory: boolean;
  model?: string;
  museArgs: string[];
}): string[] {
  const extra = opts.museArgs.filter((a) => a !== "--yolo" && a !== "--disable-sandbox" && a !== "--disable-approval");
  const resume = opts.continueLast && opts.workspaceHasHistory ? ["resume", "--last"] : [];
  const model = opts.model && opts.model.trim() ? ["--model", opts.model.trim()] : [];
  return [...opts.museCmd, "--yolo", ...resume, ...model, ...extra];
}

function normalizeWsRoot(p: string): string {
  let s = p;
  if (s.startsWith("\\\\?\\")) s = s.slice(4);
  return s.replace(/\\/g, "/").toLowerCase();
}

/** 在会话存储中按 session_id 定位 session.jsonl（Hook 的 transcript_path 在 exec 模式下为空，TUI 模式未知） */
export function findMuseTranscriptPath(sessionsDir: string, sessionId: string): string | undefined {
  if (!sessionsDir || !sessionId || !existsSync(sessionsDir)) return undefined;
  let years: string[];
  try { years = readdirSync(sessionsDir); } catch { return undefined; }
  for (const y of years) {
    const yDir = join(sessionsDir, y);
    let months: string[];
    try { months = readdirSync(yDir); } catch { continue; }
    for (const m of months) {
      // 结构为 YYYY/MM/DD/<sid>/session.jsonl
      let days: string[];
      try { days = readdirSync(join(yDir, m)); } catch { continue; }
      for (const d of days) {
        const f = join(yDir, m, d, sessionId, "session.jsonl");
        if (existsSync(f)) return f;
      }
    }
  }
  return undefined;
}

/** 工作区是否已有 muse 历史会话（决定 resume --last 是否可用；无历史时 resume 会打开选择器，不可盲用） */
export function museWorkspaceHasHistory(sessionsDir: string, cwd: string): boolean {
  if (!sessionsDir || !cwd || !existsSync(sessionsDir)) return false;
  const target = normalizeWsRoot(cwd);
  const candidates: string[] = [];
  try {
    for (const y of readdirSync(sessionsDir)) {
      const yDir = join(sessionsDir, y);
      for (const m of readdirSync(yDir)) {
        const mDir = join(yDir, m);
        for (const d of readdirSync(mDir)) {
          const dDir = join(mDir, d);
          for (const sid of readdirSync(dDir)) {
            const f = join(dDir, sid, "session.jsonl");
            if (existsSync(f)) {
              try { candidates.push(f); } catch { /* ignore */ }
            }
          }
        }
      }
    }
  } catch { return false; }
  // 按修改时间新→旧，最多看 40 个会话（仅读头部 64KB 找 metadata.workspace_root）
  const withTime = candidates
    .map((f) => { try { return { f, t: statSync(f).mtimeMs }; } catch { return { f, t: 0 }; } })
    .sort((a, b) => b.t - a.t)
    .slice(0, 40);
  for (const { f } of withTime) {
    try {
      const head = readFileSync(f).subarray(0, 65536).toString("utf8");
      const m = /"workspace_root"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(head);
      if (!m) continue;
      let root = m[1]!;
      try { root = JSON.parse(`"${root}"`) as string; } catch { /* keep raw */ }
      if (normalizeWsRoot(root) === target) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function createMuseAdapter(): AgentAdapter {
  let sessionsDir = "";
  const transcriptBySession = new Map<string, string>();

  return {
    kind: "muse",
    displayName: "Muse",
    shortLabel: "Muse",
    capabilities: {
      structuredTimeline: true,
      questionCard: "pty",
      planApprovalCard: false,
      mcpSendFile: "ephemeral",
      tuiSlashCommands: true,
      resumeByContinue: true,
    },

    checkBinary(cfg: DockConfig): string | null {
      try {
        resolveMuse({ configMusePath: cfg.musePath, runVersion: () => undefined });
        return null;
      } catch (e) {
        if (e instanceof MuseNotFoundError) return e.message;
        return MUSE_INSTALL_HINT;
      }
    },

    inspectBinary(cfg: DockConfig) {
      try {
        const m = resolveMuse({ configMusePath: cfg.musePath });
        return { ok: true, path: m.resolvedPath, ...(m.version ? { version: m.version } : {}) };
      } catch (e) {
        return { ok: false, error: e instanceof MuseNotFoundError ? e.message : String(e).slice(0, 120) };
      }
    },

    buildDirectLaunch(ctx: DirectLaunchContext) {
      const cmd = resolveMuse({ configMusePath: ctx.cfg.musePath, runVersion: () => undefined }).cmd;
      const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
      return {
        cmd,
        args: buildMuseArgs({
          museCmd: [],
          continueLast: ctx.continueLast,
          workspaceHasHistory: ctx.continueLast ? museWorkspaceHasHistory(join(dataHome, "muse", "sessions"), ctx.cwd) : false,
          model: ctx.cfg.museModel,
          museArgs: ctx.cfg.museArgs ?? [],
        }),
      };
    },

    prepareSession(ctx: AdapterPrepareContext): PreparedLaunch {
      const muse = resolveMuse({ configMusePath: ctx.config.musePath, runVersion: () => undefined });
      const baseEnv = ctx.baseEnv;
      const realConfigHome = str(baseEnv.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
      const realMuseConfigDir = join(realConfigHome, "muse");
      const realDataHome = str(baseEnv.XDG_DATA_HOME) ?? join(homedir(), ".local", "share");
      sessionsDir = join(realDataHome, "muse", "sessions");

      const sessionCfg = buildMuseSessionConfig({
        sessionId: ctx.sessionId,
        home: ctx.home,
        hookBaseUrl: ctx.hookBaseUrl,
        realMuseConfigDir,
      });

      const hasHistory = ctx.continueLast ? museWorkspaceHasHistory(sessionsDir, ctx.cwd) : false;
      const effectiveModel = ctx.overrides?.model !== undefined ? ctx.overrides.model : ctx.config.museModel;
      const argv = buildMuseArgs({
        museCmd: muse.cmd,
        continueLast: ctx.continueLast,
        workspaceHasHistory: hasHistory,
        model: effectiveModel,
        museArgs: ctx.config.museArgs,
      });
      log("info", "session", "muse launch prepared", { resume: argv.includes("resume"), hasHistory });

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined) env[k] = v;
      for (const k of MUSE_NESTED_ENV) delete env[k];
      Object.assign(env, ctx.config.env);
      if (ctx.overrides?.envFile && existsSync(ctx.overrides.envFile)) {
        const text = readFileSync(ctx.overrides.envFile, "utf8").replace(/^\uFEFF/, "");
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.trim();
          if (!line || line.startsWith("#")) continue;
          const eq = line.indexOf("=");
          if (eq <= 0) continue;
          const k = line.slice(0, eq).trim();
          let v = line.slice(eq + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
          if (k) env[k] = v;
        }
      }
      // 临时配置目录是 dock 托管门控（Hook 环境变量会被 muse 脱敏，必须用配置目录隔离）
      env.XDG_CONFIG_HOME = sessionCfg.configHome;

      return {
        argv,
        env,
        cleanup: () => removeSessionRun(ctx.sessionId, ctx.home),
      };
    },

    createTranscriptReader(path: string) {
      return new MuseTranscriptReader(path);
    },

    normalizeHookEvent(event: string, bodyRaw: Record<string, unknown>): NormalizedHookResult {
      const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
      const toolName = str(body.tool_name);

      if (toolName && INTERNAL_TOOLS.has(toolName)) {
        return { event: "MuseInternal", body: {} };
      }

      const common: Record<string, unknown> = { ...body };
      const sid = str(body.session_id);
      if (sid && !str(body.transcript_path)) {
        let tp = transcriptBySession.get(sid);
        if (!tp && sessionsDir) {
          tp = findMuseTranscriptPath(sessionsDir, sid);
          if (tp) transcriptBySession.set(sid, tp);
        }
        if (tp) common.transcript_path = tp;
      }

      // 注：request_user_input 不触发 PreToolUse/PostToolUse Hook（实测），
      // 其提问卡片改由 MuseTranscriptReader 的 user_input_prompt_requested 记录驱动（见 muse-transcript.ts）。
      return { event, body: common };
    },

    driveLocalDecision: driveMuseQuestionDecision,

    formatTool: formatMuseTool,

    extractWrittenFile: extractMuseWrittenFile,

    nestedEnvKeys() {
      return MUSE_NESTED_ENV;
    },

    submitSettleDelay(textLength: number): number {
      // 实测 muse 输入处理约 150ms 基数 + 近 1ms/字：回车早于处理完成只会换行（45字阈值约200ms、200字约400ms、640字约800ms）
      return Math.min(4000, Math.max(200, 200 + Math.floor((textLength * 6) / 5)));
    },

    selectTrustStep(yes: boolean, screenText: string): TrustSelectionStep {
      // muse 信任/沙箱对话框实测：选项行以高亮标记（⟩/❯/>）标出当前项，信任类选项在前、退出类在后
      const lines = screenText.split(/\r?\n/);
      const highlighted = lines.find((l) => /^\s*[>❯›⟩]/.test(l) && /trust|continue|exit|quit/i.test(l));
      if (!highlighted) return { shouldEnter: false };
      const onTrust = /trust and continue|trust this folder|trust|continue/i.test(highlighted) && !/exit|quit|don't trust|do not trust/i.test(highlighted);
      const onExit = /exit|quit|don't trust|do not trust/i.test(highlighted);
      if ((yes && onTrust) || (!yes && onExit)) return { shouldEnter: true };
      if (!onTrust && !onExit) return { shouldEnter: false };
      return { shouldEnter: false, moveKey: yes ? "up" : "down" };
    },
  };
}

import { existsSync, readFileSync } from "node:fs";
import { setAgentEnv } from "../../session/agent-proxy";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DockConfig } from "../../config";
import { log } from "../../log";
import { removeSessionRun } from "../../session/plugin";
import { findMuseTranscriptPath, museWorkspaceHasHistory } from "./muse-history";
export { findMuseTranscriptPath, museWorkspaceHasHistory } from "./muse-history";
import type { AdapterPrepareContext, AgentAdapter, DirectLaunchContext, NormalizedHookResult, PreparedLaunch, TrustSelectionStep } from "../types";
import { buildMuseOverrides } from "./muse-config";
import { driveMuseQuestionDecision, matchesMuseSettlement, museQuestionPage, museSubmitDelay } from "./muse-decisions";
import { formatMuseTool, extractMuseWrittenFile } from "./muse-tool-format";
import { MUSE_INSTALL_HINT, MuseNotFoundError, museNativeCommand, resolveMuse } from "./muse-path";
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

function sessionsRoot(env: Record<string, string | undefined>): string {
  return str(env.MUSE_SESSIONS_DIR) ?? join(str(env.XDG_DATA_HOME) ?? join(homedir(), ".local", "share"), "muse", "sessions");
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
        resolveMuse({ configMusePath: cfg.musePath, envMusePath: cfg.env.CARROXDOCK_MUSE_PATH, runVersion: () => undefined });
        return null;
      } catch (e) {
        if (e instanceof MuseNotFoundError) return e.message;
        return MUSE_INSTALL_HINT;
      }
    },

    inspectBinary(cfg: DockConfig) {
      try {
        const m = resolveMuse({ configMusePath: cfg.musePath, envMusePath: cfg.env.CARROXDOCK_MUSE_PATH });
        return { ok: true, path: m.resolvedPath, ...(m.version ? { version: m.version } : {}) };
      } catch (e) {
        return { ok: false, error: e instanceof MuseNotFoundError ? e.message : String(e).slice(0, 120) };
      }
    },

    buildDirectLaunch(ctx: DirectLaunchContext) {
      const env = { ...process.env, ...ctx.cfg.env };
      const cmd = resolveMuse({ configMusePath: ctx.cfg.musePath, envMusePath: env.CARROXDOCK_MUSE_PATH, runVersion: () => undefined }).cmd;
      return {
        cmd,
        args: buildMuseArgs({
          museCmd: [],
          continueLast: ctx.continueLast,
          workspaceHasHistory: ctx.continueLast ? museWorkspaceHasHistory(sessionsRoot(env), ctx.cwd) : false,
          model: ctx.cfg.museModel,
          museArgs: ctx.cfg.museArgs ?? [],
        }),
      };
    },

    prepareSession(ctx: AdapterPrepareContext): PreparedLaunch {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(ctx.baseEnv)) if (v !== undefined) setAgentEnv(env, k, v);
      for (const [k, v] of Object.entries(ctx.config.env)) setAgentEnv(env, k, v);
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
          if (k) setAgentEnv(env, k, v);
        }
      }
      for (const k of MUSE_NESTED_ENV) delete env[k];
      const muse = resolveMuse({ configMusePath: ctx.config.musePath, envMusePath: env.CARROXDOCK_MUSE_PATH, runVersion: () => undefined });
      sessionsDir = sessionsRoot(env);
      const hasHistory = ctx.continueLast && museWorkspaceHasHistory(sessionsDir, ctx.cwd);
      const argv = buildMuseArgs({
        museCmd: museNativeCommand(muse.cmd), continueLast: ctx.continueLast, workspaceHasHistory: hasHistory,
        model: ctx.overrides?.model ?? ctx.config.museModel, museArgs: ctx.config.museArgs,
      });
      argv.push(...buildMuseOverrides({
        sessionId: ctx.sessionId, home: ctx.home, hookBaseUrl: ctx.hookBaseUrl,
        realMuseConfigDir: join(str(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config"), "muse"),
      }));
      log("info", "session", "muse launch prepared", { resume: hasHistory, hasHistory });
      return { argv, env, cleanup: () => { transcriptBySession.clear(); removeSessionRun(ctx.sessionId, ctx.home); } };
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
    questionPage: museQuestionPage,
    matchesSettlement: matchesMuseSettlement,

    formatTool: formatMuseTool,

    extractWrittenFile: extractMuseWrittenFile,

    nestedEnvKeys() {
      return MUSE_NESTED_ENV;
    },

    submitSettleDelay: museSubmitDelay,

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

/** 仅覆盖当前进程，不复制认证文件，不改变登录目录。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { runDir } from "../../paths";
import { join } from "node:path";
import { selfCommand } from "../../self-command";

export const MUSE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Stop",
  "SessionEnd",
] as const;

const MATCHER_EVENTS = new Set<string>(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"]);

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * muse 在 Windows 下经 cmd.exe 执行 Hook 命令（实测：Claude 式 \" 转义会让 cmd 报
 * '\"...\bun.exe\"' is not recognized）。这里按平台选引用方式：
 * win32 只对含空白/特殊字符的段加裸双引号；POSIX 用单引号（与 agy 插件一致）。
 */
export function buildMuseHookCommand(event: string, hookBaseUrl: string, selfCmd: string[] = selfCommand(), platform: NodeJS.Platform = process.platform): string {
  const parts = [...selfCmd, "hook-forward", "--url", `${hookBaseUrl}/${event}`];
  if (platform === "win32") {
    return parts.map((p) => (/[\s&|<>^%"]/.test(p) ? `"${p.replace(/"/g, "")}"` : p)).join(" ");
  }
  return parts.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
}

export function buildMuseHookEntry(event: string, hookBaseUrl: string, selfCmd: string[] = selfCommand(), platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const timeout = event === "PermissionRequest" ? 600 : 10;
  const entry: Record<string, unknown> = {
    hooks: [{ type: "command", command: buildMuseHookCommand(event, hookBaseUrl, selfCmd, platform), timeout }],
  };
  if (MATCHER_EVENTS.has(event)) entry.matcher = "*";
  return entry;
}

/** 同一事件的 -c 覆盖会替换数组；合并已配置的处理器，保留其他设置和受管 Hook。
 * 不把用户自有 Hook（含命令或环境密钥）带入进程参数：有同名处理器时走独立文件。
 */
export function buildMuseOverrides(opts: {
  sessionId: string; home: string; hookBaseUrl: string; realMuseConfigDir: string; selfCmd?: string[];
}): string[] {
  const cmd = opts.selfCmd ?? selfCommand();
  const settingsPath = join(opts.realMuseConfigDir, "settings.json");
  const settings: unknown = existsSync(settingsPath)
    ? JSON.parse(readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "")) : {};
  if (!isRec(settings)) throw new Error("Muse 用户设置格式不正确");
  const existing = isRec(settings.hooks) ? settings.hooks : {};
  const overrides: string[] = [];
  const hooks = Object.fromEntries(MUSE_HOOK_EVENTS.map((event) => [event, [buildMuseHookEntry(event, opts.hookBaseUrl, cmd)]]));
  if (settings.managed_hooks_path && MUSE_HOOK_EVENTS.some((event) => existing[event] !== undefined)) {
    throw new Error("Muse 已同时配置同名 Hook 和 managed_hooks_path，拒绝覆盖已有处理器");
  }
  if (!settings.managed_hooks_path) {
    const dir = runDir(opts.sessionId, opts.home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "muse-hooks.json");
    writeFileSync(file, JSON.stringify({ schema_version: 1, hooks }), { mode: 0o600, flag: "wx" });
    overrides.push("-c", `managed_hooks_path=${JSON.stringify(file)}`);
  } else {
    for (const [event, entries] of Object.entries(hooks)) overrides.push("-c", `hooks.${event}=${JSON.stringify(entries)}`);
  }
  const mcp = { command: cmd[0]!, args: [...cmd.slice(1), "mcp-bridge", "--session-id", opts.sessionId, "--home", opts.home] };
  overrides.push("-c", `mcpServers.cdock=${JSON.stringify(mcp)}`);
  return overrides;
}

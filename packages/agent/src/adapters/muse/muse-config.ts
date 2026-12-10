/**
 * Muse 会话级临时配置目录构建器：
 * muse 的 Hook 子进程环境被脱敏（仅注入 MUSE_SESSION_ID/MUSE_THREAD_ID，自定义变量全部剥离），
 * 无法用 agy 式全局插件 + env 门控；改用每会话临时 XDG_CONFIG_HOME：
 * - muse/settings.json = 用户真实设置合并 + dock Hook 转发 + cdock MCP（send_file）
 * - muse/auth.json 从用户真实配置目录硬链接（失败回退拷贝），共享账号登录态
 * 会话结束随 runDir 一起删除（removeSessionRun），真实用户配置目录不被写入。
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDir } from "../../paths";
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

/** 合并用户设置：保留用户其它字段与自有 Hook（dock 的追加在后），cdock MCP 覆盖同名项 */
export function buildMuseSettings(userSettings: Record<string, unknown>, opts: {
  sessionId: string;
  home: string;
  hookBaseUrl: string;
  selfCmd?: string[];
}): Record<string, unknown> {
  const selfCmd = opts.selfCmd ?? selfCommand();
  const out: Record<string, unknown> = { ...userSettings };
  out.schema_version = 1;

  const userHooks = isRec(userSettings.hooks) ? userSettings.hooks : {};
  const hooks: Record<string, unknown> = { ...userHooks };
  for (const event of MUSE_HOOK_EVENTS) {
    const mine = buildMuseHookEntry(event, opts.hookBaseUrl, selfCmd);
    const existing = hooks[event];
    hooks[event] = Array.isArray(existing) ? [...existing, mine] : [mine];
  }
  out.hooks = hooks;

  const userMcp = isRec(userSettings.mcpServers) ? userSettings.mcpServers : {};
  out.mcpServers = {
    ...userMcp,
    cdock: {
      type: "stdio",
      command: selfCmd[0]!,
      args: [...selfCmd.slice(1), "mcp-bridge", "--session-id", opts.sessionId, "--home", opts.home],
    },
  };
  return out;
}

export interface MuseSessionConfig {
  /** 临时 XDG_CONFIG_HOME（传给子进程 env） */
  configHome: string;
  museConfigDir: string;
}

export function buildMuseSessionConfig(opts: {
  sessionId: string;
  home: string;
  hookBaseUrl: string;
  /** 用户真实 muse 配置目录（~/.config/muse 或 $XDG_CONFIG_HOME/muse），auth.json 来源 */
  realMuseConfigDir: string;
  selfCmd?: string[];
}): MuseSessionConfig {
  const base = runDir(opts.sessionId, opts.home);
  const configHome = join(base, "muse-config");
  const museConfigDir = join(configHome, "muse");
  mkdirSync(museConfigDir, { recursive: true });

  let userSettings: Record<string, unknown> = {};
  const realSettingsPath = join(opts.realMuseConfigDir, "settings.json");
  if (existsSync(realSettingsPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(realSettingsPath, "utf8"));
      if (isRec(parsed)) userSettings = parsed;
    } catch { /* 用户设置损坏时按空设置起步，dock 功能不受影响 */ }
  }
  const settings = buildMuseSettings(userSettings, {
    sessionId: opts.sessionId,
    home: opts.home,
    hookBaseUrl: opts.hookBaseUrl,
    selfCmd: opts.selfCmd,
  });
  writeFileSync(join(museConfigDir, "settings.json"), JSON.stringify(settings, null, 2), "utf8");

  const realAuth = join(opts.realMuseConfigDir, "auth.json");
  const dstAuth = join(museConfigDir, "auth.json");
  if (existsSync(realAuth) && !existsSync(dstAuth)) {
    try {
      linkSync(realAuth, dstAuth);
    } catch {
      try { copyFileSync(realAuth, dstAuth); } catch { /* 无登录态时由 muse 自行处理未登录提示 */ }
    }
  }

  return { configHome, museConfigDir };
}

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runHidden } from "../../proc";

export const MUSE_INSTALL_HINT = "未找到 Muse CLI (muse)，请先安装 muse 或在配置中设置 musePath";

export class MuseNotFoundError extends Error {
  constructor(message = MUSE_INSTALL_HINT) {
    super(message);
    this.name = "MuseNotFoundError";
  }
}

export interface MuseResolution {
  cmd: string[];
  resolvedPath: string;
  version?: string;
}

export interface ResolveMuseDeps {
  configMusePath?: string;
  envMusePath?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  which?: (name: string) => string | null;
  runVersion?: (cmd: string[]) => string | undefined;
  localAppData?: string;
  home?: string;
}

function defaultWhich(name: string, platform: NodeJS.Platform): string | null {
  try {
    const r = runHidden(platform === "win32" ? ["where.exe", name] : ["which", name], 5000);
    if (r.exitCode !== 0) return null;
    const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first ?? null;
  } catch {
    return null;
  }
}

function defaultRunVersion(cmd: string[]): string | undefined {
  try {
    const r = runHidden([...cmd, "--version"], 5000);
    if (r.exitCode !== 0) return undefined;
    const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first || undefined;
  } catch {
    return undefined;
  }
}

export function resolveMuse(deps: ResolveMuseDeps = {}): MuseResolution {
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const which = deps.which ?? ((n: string) => defaultWhich(n, platform));
  const runVersion = deps.runVersion ?? defaultRunVersion;

  const explicit = (deps.configMusePath ?? deps.envMusePath ?? process.env.CARROXDOCK_MUSE_PATH ?? "").trim();
  if (explicit) {
    if (!exists(explicit)) throw new MuseNotFoundError(`配置的 musePath 不存在：${explicit}`);
    const cmd = [explicit];
    const version = runVersion(cmd);
    return { cmd, resolvedPath: explicit, ...(version ? { version } : {}) };
  }

  const found = which(platform === "win32" ? "muse.exe" : "muse") ?? (platform === "win32" ? which("muse") : null);
  if (found && exists(found)) {
    const cmd = [found];
    const version = runVersion(cmd);
    return { cmd, resolvedPath: found, ...(version ? { version } : {}) };
  }

  const home = deps.home ?? homedir();
  const localAppData = deps.localAppData ?? process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const candidates =
    platform === "win32"
      ? [
          join(localAppData, "Programs", "muse", "muse.exe"),
          join(home, ".local", "bin", "muse.exe"),
        ]
      : ["/usr/local/bin/muse", join(home, ".local", "bin", "muse"), join(home, "bin", "muse"), "/usr/bin/muse"];

  for (const p of candidates) {
    if (exists(p)) {
      const cmd = [p];
      const version = runVersion(cmd);
      return { cmd, resolvedPath: p, ...(version ? { version } : {}) };
    }
  }

  throw new MuseNotFoundError();
}

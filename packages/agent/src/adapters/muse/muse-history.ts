import { closeSync, openSync, readSync, readdirSync } from "node:fs";
import { join, posix, win32 } from "node:path";

function normalizeWsRoot(p: string): string {
  const windows = /^(?:\\\\\?\\|[a-zA-Z]:[\\/]|\\\\)/.test(p);
  if (windows) {
    const plain = p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
    return win32.normalize(plain.replace(/\//g, "\\")).replace(/[\\]+$/, "").toLowerCase();
  }
  return posix.normalize(p).replace(/\/$/, "") || "/";
}

function entries(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return []; }
}

function* dayDirs(sessionsDir: string): Generator<string> {
  for (const year of entries(sessionsDir).sort().reverse()) {
    const y = join(sessionsDir, year);
    for (const month of entries(y).sort().reverse()) {
      const m = join(y, month);
      for (const day of entries(m).sort().reverse()) yield join(m, day);
    }
  }
}

/** 按会话 ID 定位日志，忽略损坏或无法访问的目录。 */
export function findMuseTranscriptPath(sessionsDir: string, sessionId: string): string | undefined {
  if (!sessionsDir || !sessionId || sessionId === "." || sessionId === ".." || /[\\/]/.test(sessionId)) return undefined;
  for (const day of dayDirs(sessionsDir)) {
    const file = join(day, sessionId, "session.jsonl");
    try { const fd = openSync(file, "r"); closeSync(fd); return file; } catch { /* 跳过不可读取的日志 */ }
  }
  return undefined;
}

/** 只读取每个日志的头部，检查全部会话而不受其他工作区数量限制。 */
export function museWorkspaceHasHistory(sessionsDir: string, cwd: string): boolean {
  if (!sessionsDir || !cwd) return false;
  const target = normalizeWsRoot(cwd);
  const buffer = Buffer.alloc(65536);
  for (const day of dayDirs(sessionsDir)) {
    for (const sid of entries(day)) {
      let fd: number | undefined;
      try {
        fd = openSync(join(day, sid, "session.jsonl"), "r");
        const count = readSync(fd, buffer, 0, buffer.length, 0);
        const match = /"workspace_root"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(buffer.toString("utf8", 0, count));
        if (match && normalizeWsRoot(JSON.parse(`"${match[1]}"`) as string) === target) return true;
      } catch { /* 单个日志损坏不影响其他会话 */ }
      finally { if (fd !== undefined) try { closeSync(fd); } catch { /* 忽略关闭错误 */ } }
    }
  }
  return false;
}

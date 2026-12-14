import { basename, isAbsolute, relative } from "node:path";
import { truncateBytes } from "@carroxdock/shared";
import { formatTool as formatClaudeTool, makeInputPreview, type ToolFormat } from "../../session/tool-format";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
function relPath(p: string, cwd?: string): string {
  if (!cwd || !isAbsolute(p)) return p;
  try { const r = relative(cwd, p); return r || p; } catch { return p; }
}
function trunc(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

function filePathOf(input: Record<string, unknown>): string {
  return (
    str(input.path) ??
    str(input.Path) ??
    str(input.file_path) ??
    str(input.filePath) ??
    str(input.filename) ??
    ""
  );
}

const SHELL_TOOLS = new Set(["powershell", "bash", "shell", "exec", "run_command", "terminal"]);
const SEARCH_TOOLS = new Set(["grep", "search", "search_files", "glob", "list_dir", "ls"]);
const AGENT_TOOLS = new Set(["subagent_spawn", "invoke_subagent", "skill", "read_skill"]);

export function formatMuseTool(nameRaw: unknown, inputRaw: unknown, cwd?: string): ToolFormat {
  const name = typeof nameRaw === "string" && nameRaw ? nameRaw : "unknown";
  const input: Record<string, unknown> = isRec(inputRaw) ? inputRaw : {};
  const inputPreview = makeInputPreview(inputRaw);

  try {
    if (SHELL_TOOLS.has(name)) {
      const cmd = (str(input.command) ?? str(input.CommandLine) ?? "").split(/\r?\n/)[0] ?? "";
      const desc = str(input.description);
      return { category: "shell", title: trunc(desc || cmd, 120) || name, inputPreview };
    }
    if (name === "read_file") {
      const p = filePathOf(input);
      return { category: "file", title: p ? relPath(p, cwd) : "读取文件", inputPreview };
    }
    if (name === "write_file") {
      const p = filePathOf(input);
      const content = str(input.content) ?? str(input.Content) ?? str(input.text) ?? str(input.contents) ?? "";
      return {
        category: "file",
        title: p ? relPath(p, cwd) : "写入文件",
        inputPreview,
        ...(p && content ? { diff: [{ path: relPath(p, cwd), before: "", after: truncateBytes(content, 20480) }] } : {}),
      };
    }
    if (name === "edit_file") {
      const p = filePathOf(input);
      const before = str(input.find) ?? str(input.old_string) ?? str(input.oldString) ?? str(input.target) ?? str(input.old) ?? str(input.search) ?? "";
      const after = str(input.new_string) ?? str(input.newString) ?? str(input.replacement) ?? str(input.new) ?? str(input.replace) ?? "";
      return {
        category: "file",
        title: p ? relPath(p, cwd) : "编辑文件",
        inputPreview,
        ...(p && (before || after)
          ? { diff: [{ path: relPath(p, cwd), before: truncateBytes(before, 20480), after: truncateBytes(after, 20480) }] }
          : {}),
      };
    }
    if (SEARCH_TOOLS.has(name)) {
      const pat = str(input.pattern) ?? str(input.query) ?? "";
      const p = str(input.path);
      return { category: "search", title: p ? `${pat} ${p}` : pat || name, inputPreview };
    }
    if (name === "web_search" || name === "search_web") {
      return { category: "web", title: str(input.query) ?? "网页搜索", inputPreview };
    }
    if (name === "web_fetch" || name === "fetch_url") {
      return { category: "web", title: str(input.url) ?? name, inputPreview };
    }
    if (AGENT_TOOLS.has(name) || name.includes("subagent")) {
      return { category: "agent", title: str(input.description) ?? str(input.role) ?? str(input.name) ?? name, inputPreview };
    }
    if (name === "request_user_input" || name === "ask_question" || name === "AskUserQuestion") {
      const qs = Array.isArray(input.questions) ? input.questions : [];
      const first = isRec(qs[0]) ? str(qs[0].question) : str(input.question);
      return { category: "other", title: first ? `提问：${trunc(first, 60)}${qs.length > 1 ? `（共 ${qs.length} 题）` : ""}` : "提问", inputPreview };
    }
    if (name === "send_file" || name.endsWith("__send_file") || name === "mcp__cdock.send_file") {
      return formatClaudeTool("send_file", input, cwd);
    }
    if (name.startsWith("mcp__") || name.includes("__")) {
      return formatClaudeTool(name, input, cwd);
    }
    void basename;
    return formatClaudeTool(name, input, cwd);
  } catch {
    return { category: "other", title: name, inputPreview };
  }
}

export function extractMuseWrittenFile(toolName: string, toolInput: unknown): { path: string; action: "created" | "modified" } | null {
  if (toolName !== "write_file" && toolName !== "edit_file") return null;
  if (!isRec(toolInput)) return null;
  const fp = filePathOf(toolInput);
  if (!fp.trim()) return null;
  return { path: fp, action: toolName === "write_file" ? "created" : "modified" };
}

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, parseConfig } from "../src/config";
import { runDir } from "../src/paths";
import { ALL_AGENT_KINDS, createAdapter, listAvailableAgents } from "../src/adapters/registry";
import { buildMuseArgs, createMuseAdapter, findMuseTranscriptPath, museWorkspaceHasHistory } from "../src/adapters/muse";
import { buildMuseQuestionDecision, driveMuseQuestionDecision, planMuseQuestionKeys } from "../src/adapters/muse/muse-decisions";
import { MuseNotFoundError, resolveMuse } from "../src/adapters/muse/muse-path";
import { extractMuseWrittenFile, formatMuseTool } from "../src/adapters/muse/muse-tool-format";
import { MuseTranscriptReader } from "../src/adapters/muse/muse-transcript";

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function envelope(payload: unknown): string {
  return JSON.stringify({ schema_version: 1, payload });
}

function fixtureSessionJsonl(): string {
  const finalRec = {
    payload_type: "runtime.session",
    payload: { kind: "run", event: { kind: "assistant_message_committed", message_id: "m3", text: "完成：结果如上" } },
  };
  const retained = JSON.stringify({
    retained_frame: "runtime.session.permission_format_declared",
    children: [{ child_index: 0, record_json: JSON.stringify(finalRec) }],
  });
  return [
    envelope({ kind: "metadata", record: { workspace_root: "\\\\?\\C:\\ws-probe", model_id: "muse-ember-1.1" } }),
    envelope({ kind: "run", event: { kind: "started", prompt: "帮我看一下文件" } }),
    envelope({ kind: "run", event: { kind: "reasoning_summary_committed", message_id: "m1", text: "先想一下" } }),
    envelope({ kind: "run", event: { kind: "assistant_message_committed", message_id: "m2", phase: "commentary", text: "正在处理" } }),
    envelope(finalRec.payload ? { kind: "run", event: finalRec.payload.event } : {}),
    retained,
  ].join("\n") + "\n";
}

describe("Muse 路径解析", () => {
  test("显式 musePath、环境变量与缺失报错", () => {
    const r = resolveMuse({
      configMusePath: "/opt/muse/muse",
      exists: (p) => p === "/opt/muse/muse",
      runVersion: () => "1.4.28",
    });
    expect(r.resolvedPath).toBe("/opt/muse/muse");
    expect(r.version).toBe("1.4.28");

    const r2 = resolveMuse({
      platform: "linux",
      which: (n) => (n === "muse" ? "/opt/muse/bin/muse" : null),
      exists: (p) => p === "/opt/muse/bin/muse",
      runVersion: () => undefined,
    });
    expect(r2.resolvedPath).toBe("/opt/muse/bin/muse");

    expect(() => resolveMuse({ platform: "linux", which: () => null, exists: () => false, home: "/nope", runVersion: () => undefined }))
      .toThrow(MuseNotFoundError);
    expect(() => resolveMuse({ configMusePath: "/missing/muse", exists: () => false, runVersion: () => undefined }))
      .toThrow(/不存在/);
  });
});

describe("Muse 启动参数", () => {
  test("恒带 --yolo（替代 --disable-sandbox）；resume 仅有历史时；模型与额外参数去重", () => {
    expect(buildMuseArgs({ museCmd: ["muse"], continueLast: true, workspaceHasHistory: false, museArgs: [] }))
      .toEqual(["muse", "--yolo"]);
    expect(buildMuseArgs({ museCmd: ["muse"], continueLast: true, workspaceHasHistory: true, museArgs: [] }))
      .toEqual(["muse", "--yolo", "resume", "--last"]);
    expect(buildMuseArgs({ museCmd: ["muse"], continueLast: false, workspaceHasHistory: true, museArgs: ["--yolo", "--disable-sandbox", "--disable-approval", "--foo"] }))
      .toEqual(["muse", "--yolo", "--foo"]);
    expect(buildMuseArgs({ museCmd: ["muse"], continueLast: false, workspaceHasHistory: false, model: "muse-ember-1.1", museArgs: [] }))
      .toEqual(["muse", "--yolo", "--model", "muse-ember-1.1"]);
  });

  test("submitSettleDelay 按长度缩放（200+1.2ms/字、上限 4000）；claude/agy 不提供", () => {
    const muse = createAdapter("muse");
    expect(muse.submitSettleDelay!(0)).toBe(200);
    expect(muse.submitSettleDelay!(6)).toBe(207);
    expect(muse.submitSettleDelay!(45)).toBe(254);
    expect(muse.submitSettleDelay!(200)).toBe(440);
    expect(muse.submitSettleDelay!(640)).toBe(968);
    expect(muse.submitSettleDelay!(100000)).toBe(4000);
    expect(createAdapter("claude").submitSettleDelay).toBeUndefined();
    expect(createAdapter("agy").submitSettleDelay).toBeUndefined();
  });
});

describe("MuseTranscriptReader", () => {
  test("committed 记录展开、保留帧去重、增量续读与历史", () => {
    const dir = mkTmp("muse-reader-");
    const file = join(dir, "session.jsonl");
    writeFileSync(file, fixtureSessionJsonl(), "utf8");

    const reader = new MuseTranscriptReader(file);
    const first = reader.readNew();
    expect(first.assistantTexts.map((a) => a.text)).toEqual(["正在处理", "完成：结果如上"]);
    expect(first.thinking.map((t) => t.text)).toEqual(["先想一下"]);
    expect(first.order.map((o) => o.kind)).toEqual(["thinking", "text", "text"]);
    expect(reader.sessionSummary).toBe("帮我看一下文件");

    // 增量追加一条新回复，只读到新增部分
    const extra = envelope({ kind: "run", event: { kind: "assistant_message_committed", message_id: "m4", text: "第二轮回复" } }) + "\n";
    writeFileSync(file, readFileSync(file, "utf8") + extra, "utf8");
    const second = reader.readNew();
    expect(second.assistantTexts.map((a) => a.text)).toEqual(["第二轮回复"]);

    const history = reader.readHistory(50);
    expect(history[0]).toEqual({ kind: "user", text: "帮我看一下文件" });
    expect(history.some((h) => h.kind === "assistant" && h.text === "第二轮回复")).toBe(true);
  });
});

describe("Muse 会话准备与 Hook 归一化", () => {
  test("原生认证目录、独立 Hook、transcript_path 自定位与清理", () => {
    const root = mkTmp("muse-prep-");
    const dockHome = join(root, "dock");
    const realCfgHome = join(root, "xdg-config");
    const realDataHome = join(root, "xdg-data");
    const realMuseCfg = join(realCfgHome, "muse");
    mkdirSync(realMuseCfg, { recursive: true });
    writeFileSync(join(realMuseCfg, "settings.json"), JSON.stringify({
      theme: "dark",
      hooks: { Stop: [{ hooks: [{ type: "command", command: "user-stop", timeout: 5 }] }] },
      mcpServers: { mine: { command: "x" } },
    }), "utf8");
    writeFileSync(join(realMuseCfg, "auth.json"), "secret-auth", "utf8");
    const sid = "01900000-0000-7000-8000-000000000001";
    const sessFile = join(realDataHome, "muse", "sessions", "2026", "12", "10", sid, "session.jsonl");
    mkdirSync(join(realDataHome, "muse", "sessions", "2026", "12", "10", sid), { recursive: true });
    writeFileSync(sessFile, fixtureSessionJsonl(), "utf8");
    const fakeExe = join(root, "muse.exe");
    writeFileSync(fakeExe, "MZ", "utf8");

    expect(findMuseTranscriptPath(join(realDataHome, "muse", "sessions"), sid)).toBe(sessFile);
    expect(museWorkspaceHasHistory(join(realDataHome, "muse", "sessions"), "C:\\ws-probe")).toBe(true);
    expect(museWorkspaceHasHistory(join(realDataHome, "muse", "sessions"), "C:\\other")).toBe(false);

    const cfg = { ...structuredClone(DEFAULT_CONFIG), musePath: fakeExe };
    const adapter = createMuseAdapter();
    expect(adapter.checkBinary(cfg)).toBeNull();
    const prepared = adapter.prepareSession({
      home: dockHome,
      sessionId: "dock-sess-1",
      cwd: "C:\\ws-probe",
      continueLast: true,
      config: cfg,
      product: null,
      hookPort: 1,
      hookToken: "t",
      hookBaseUrl: "http://127.0.0.1:1/hook/t",
      baseEnv: { XDG_CONFIG_HOME: realCfgHome, XDG_DATA_HOME: realDataHome },
    });
    expect(prepared.argv.slice(0, 4)).toEqual([fakeExe, "--yolo", "resume", "--last"]);
    expect(prepared.env.XDG_CONFIG_HOME).toBe(realCfgHome);
    const dir = runDir("dock-sess-1", dockHome);
    const settings = JSON.parse(readFileSync(join(dir, "muse-hooks.json"), "utf8"));
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain("hook-forward");
    expect(settings.hooks.PermissionRequest[0].hooks[0].timeout).toBe(600);
    expect(prepared.argv.join(" ")).not.toContain("user-stop");
    expect(prepared.argv.join(" ")).toContain("mcpServers.cdock=");
    expect(prepared.argv.join(" ")).toContain("mcp-bridge");
    expect(existsSync(join(dir, "muse-config"))).toBe(false);
    expect(readFileSync(join(realMuseCfg, "auth.json"), "utf8")).toBe("secret-auth");
    expect(JSON.parse(readFileSync(join(realMuseCfg, "settings.json"), "utf8")).hooks.Stop).toHaveLength(1);

    const norm = adapter.normalizeHookEvent("SessionStart", { session_id: sid, transcript_path: null, source: "startup" });
    expect(norm.event).toBe("SessionStart");
    expect(norm.body.transcript_path).toBe(sessFile);

    const internal = adapter.normalizeHookEvent("PreToolUse", { tool_name: "submit_reminder_decision", tool_input: {} });
    expect(internal.event).toBe("MuseInternal");

    prepared.cleanup();
    expect(existsSync(runDir("dock-sess-1", dockHome))).toBe(false);
  });
});

describe("Muse 提问决策与键位", () => {
  const q = { multiSelect: false, options: [{ label: "red" }, { label: "blue" }, { label: "green" }] };

  test("单选、无效回答拒绝、多选定位到提交行", () => {
    const down = "\x1b[B";
    expect(planMuseQuestionKeys(q, ["blue"], false)).toEqual([down, "\r"]);
    expect(planMuseQuestionKeys(q, ["yellow"], false)).toEqual([]);
    expect(planMuseQuestionKeys(q, [], false)).toEqual([]);
    expect(planMuseQuestionKeys({ ...q, multiSelect: true }, ["red", "green"], false))
      .toEqual([" ", down, down, " ", down, down, "\r"]);
  });

  test("构建决策卡：questions 数组与单题两种输入形状", () => {
    const d1 = buildMuseQuestionDecision({ questions: [{ question: "选颜色", multiSelect: false, options: [{ label: "red", description: "红" }, "blue"] }] });
    expect(d1?.kind).toBe("question");
    expect(d1?.questions?.[0]?.options).toEqual([{ label: "red", description: "红" }, { label: "blue" }]);

    const d2 = buildMuseQuestionDecision({ question: "选大小", options: ["大", "小"] });
    expect(d2?.questions?.[0]?.question).toBe("选大小");

    expect(buildMuseQuestionDecision({ nope: 1 })).toBeNull();
    expect(buildMuseQuestionDecision(null)).toBeNull();
  });

  test("driveLocalDecision 按计划写入按键", async () => {
    const writes: string[] = [];
    const res = await driveMuseQuestionDecision(
      {
        decisionId: "d1", kind: "question", toolName: "request_user_input", title: "Muse 提问",
        inputPreview: "选颜色", createdAt: 1, canAllowSession: false, viaTerminal: true,
        questions: [{ question: "选颜色", multiSelect: false, options: q.options }],
      },
      { action: "answer", answers: { "选颜色": ["green"] } },
      {
        writePty: (d) => { writes.push(d); },
        getScreenText: async () => `选颜色\n> ${writes.length + 1}. ${q.options[writes.length]?.label}\nEnter to select · Esc to interrupt`,
        getApplicationCursorKeys: () => false,
      },
      async () => { /* instant */ },
    );
    expect(res.ok).toBe(true);
    expect(writes).toEqual(["\x1b[B", "\x1b[B", "\r"]);
  });
});

describe("Muse 工具格式化与产物提取", () => {
  test("powershell/read_file/write_file/edit_file 标题与 diff", () => {
    const ps = formatMuseTool("powershell", { command: "echo hi\necho bye", description: "打招呼" }, "C:\\ws");
    expect(ps.category).toBe("shell");
    expect(ps.title).toBe("打招呼");

    const wf = formatMuseTool("write_file", { path: "C:\\ws\\a.txt", content: "hello" }, "C:\\ws");
    expect(wf.category).toBe("file");
    expect(wf.title).toBe("a.txt");
    expect(wf.diff?.[0]?.after).toBe("hello");

    const ef = formatMuseTool("edit_file", { path: "C:\\ws\\b.ts", old_string: "x", new_string: "y" }, "C:\\ws");
    expect(ef.diff?.[0]?.before).toBe("x");
    expect(ef.diff?.[0]?.after).toBe("y");

    expect(extractMuseWrittenFile("write_file", { path: "C:\\ws\\a.txt" })).toEqual({ path: "C:\\ws\\a.txt", action: "created" });
    expect(extractMuseWrittenFile("edit_file", { file_path: "b.ts" })).toEqual({ path: "b.ts", action: "modified" });
    expect(extractMuseWrittenFile("read_file", { path: "a.txt" })).toBeNull();
  });
});

describe("Muse 信任对话框选择", () => {
  test("高亮在信任项直接回车；在退出项时移动", () => {
    const adapter = createMuseAdapter();
    const onTrust = "Muse needs a sandbox\n⟩ Trust and continue\n  Set up sandbox later";
    expect(adapter.selectTrustStep(true, onTrust)).toEqual({ shouldEnter: true });
    const onExit = "  Trust and continue\n⟩ Exit";
    expect(adapter.selectTrustStep(true, onExit)).toEqual({ shouldEnter: false, moveKey: "up" });
    expect(adapter.selectTrustStep(false, onExit)).toEqual({ shouldEnter: true });
    expect(adapter.selectTrustStep(false, onTrust)).toEqual({ shouldEnter: false, moveKey: "down" });
    expect(adapter.selectTrustStep(true, "普通界面没有对话框")).toEqual({ shouldEnter: false });
  });
});

describe("Muse 提问记录与引擎回调", () => {
  test("user_input_prompt_requested/settled 展开为 prompts 且只发一次", async () => {
    const dir = mkTmp("muse-prompt-");
    const file = join(dir, "session.jsonl");
    const req = envelope({
      kind: "run",
      event: {
        kind: "user_input_prompt_requested",
        prompt_id: "p1",
        tool_call_id: "call-1",
        tool_name: "request_user_input",
        questions: [{ header: "Color", id: "favorite_color", question: "最喜欢哪种颜色？", options: [{ label: "red", description: "红色" }, { label: "blue" }] }],
      },
    });
    const settled = envelope({ kind: "run", event: { kind: "user_input_prompt_settled", prompt_id: "p1", outcome: "answered" } });
    writeFileSync(file, req + "\n" + req + "\n" + settled + "\n", "utf8");

    const reader = new MuseTranscriptReader(file);
    const res = reader.readNew();
    expect(res.prompts).toEqual([{
      promptId: "p1",
      questions: [{ id: "favorite_color", question: "最喜欢哪种颜色？", header: "Color", multiSelect: false, options: [{ label: "red", description: "红色" }, { label: "blue" }] }],
    }]);
    expect(res.promptSettled).toEqual([{promptId: "p1", outcome: "answered"}]);
    expect(reader.readNew().prompts).toBeUndefined();

    // 引擎转发：SessionStart 带上 transcript_path 后 readJsonlNow 触发回调
    const { BlockEngine } = await import("../src/session/block-engine");
    const seen: string[] = [];
    const engine = new BlockEngine({
      cwd: dir,
      createTranscriptReader: (p) => new MuseTranscriptReader(p),
      onUserInputPrompt: (p) => { seen.push(`prompt:${p.promptId}`); },
      onUserInputSettled: (pid) => { seen.push(`settled:${pid.promptId}`); },
    });
    engine.handleEvent("SessionStart", { session_id: "s1", transcript_path: file, source: "startup" });
    engine.readJsonlNow();
    expect(seen).toEqual(["settled:p1"]); // 同批已落定的题不再闪现开卡
    engine.dispose();
  });

  test("win32 Hook 命令不产生 cmd 无法识别的转义引号", async () => {
    const { buildMuseHookCommand } = await import("../src/adapters/muse/muse-config");
    const cmd = buildMuseHookCommand("SessionStart", "http://127.0.0.1:9/hook/t", ["C:\\Users\\Me\\.bun\\bin\\bun.exe", "D:\\Project\\x\\main.ts"], "win32");
    expect(cmd).not.toContain('\\"');
    expect(cmd).toContain("C:\\Users\\Me\\.bun\\bin\\bun.exe");
    expect(cmd).toContain("hook-forward");
    const spaced = buildMuseHookCommand("Stop", "http://127.0.0.1:9/hook/t", ["C:\\Program Files\\bun\\bun.exe"], "win32");
    expect(spaced).toContain('"C:\\Program Files\\bun\\bun.exe"');
    expect(spaced).not.toContain('\\"');
  });
});

describe("注册表与配置", () => {
  test("ALL_AGENT_KINDS 含 muse 且 listAvailableAgents 可见", () => {
    expect(ALL_AGENT_KINDS).toContain("muse");
    expect(createAdapter("muse").kind).toBe("muse");
    const root = mkTmp("muse-reg-");
    const fakeExe = join(root, "muse.exe");
    writeFileSync(fakeExe, "MZ", "utf8");
    const cfg = { ...structuredClone(DEFAULT_CONFIG), musePath: fakeExe };
    const agents = listAvailableAgents(cfg, null);
    expect(agents.some((a) => a.kind === "muse" && a.label === "Muse")).toBe(true);
  });

  test("parseAgentKind 与 parseSessionArgs 认 muse 且拒绝未知值", async () => {
    const { parseAgentKind } = await import("../src/adapters/registry");
    expect(parseAgentKind("muse")).toBe("muse");
    expect(parseAgentKind(" Muse ")).toBe("muse");
    expect(parseAgentKind("agy")).toBe("agy");
    expect(parseAgentKind("codex")).toBeUndefined();
    expect(parseAgentKind(42)).toBeUndefined();

    const { parseSessionArgs } = await import("../src/session/host");
    const base = { "host-id": "h1", cwd: "D:\\Project" };
    expect(parseSessionArgs({ ...base, agent: "muse" })?.agent).toBe("muse");
    expect(parseSessionArgs({ ...base, agent: "agy" })?.agent).toBe("agy");
    expect(parseSessionArgs({ ...base, agent: "codex" })?.agent).toBeUndefined();
    expect(parseSessionArgs({ ...base })?.agent).toBeUndefined();
  });

  test("parseConfig 接受 defaultAgent=muse 与 muse 字段", () => {
    const cfg = parseConfig({ defaultAgent: "muse", musePath: "C:\\m\\muse.exe", museArgs: ["--foo"], museModel: "muse-ember-1.1" });
    expect(cfg.defaultAgent).toBe("muse");
    expect(cfg.musePath).toBe("C:\\m\\muse.exe");
    expect(cfg.museModel).toBe("muse-ember-1.1");
  });
});

describe("协议读路径宽容（未知内核不整条拒收）", () => {
  test("snapshot/summary 含未来内核值仍通过且原文保留；写路径仍严格", async () => {
    const { parseAgentMsg, parseBrowserMsg } = await import("@carroxdock/shared");
    const snap = parseAgentMsg({
      type: "snapshot", v: 1,
      device: { name: "pc", workDirs: [], allowAnyDir: false, agents: [{ kind: "codex", label: "Codex" }, { kind: "muse", label: "Muse" }], defaultAgent: "codex" },
      sessions: [{
        sessionId: "s1", title: "t", cwd: "D:\\x", origin: "pc", startedAt: 1,
        agent: "codex", agentLabel: "Codex",
        state: { phase: "idle", since: 1, activeTools: 0 }, pendingDecisions: 0, lastSeq: 0,
      }],
    });
    expect(snap.ok).toBe(true);
    if (snap.ok && snap.data.type === "snapshot") {
      expect(snap.data.device.agents?.[0]?.kind as string).toBe("codex");
      expect(snap.data.device.defaultAgent as string).toBe("codex");
      expect(snap.data.sessions[0]?.agent as string).toBe("codex");
    }
    const openBad = parseBrowserMsg({ type: "session.open", v: 1, reqId: "r1", cwd: "D:\\x", continueLast: false, agent: "codex" });
    expect(openBad.ok).toBe(false);
    const openGood = parseBrowserMsg({ type: "session.open", v: 1, reqId: "r1", cwd: "D:\\x", continueLast: false, agent: "muse" });
    expect(openGood.ok).toBe(true);
  });
});

describe("适配器直启构建 buildDirectLaunch", () => {
  test("muse 直启参数：恒带 --yolo，有历史时 resume", () => {
    const root = mkTmp("muse-direct-");
    const fakeExe = join(root, "muse.exe");
    writeFileSync(fakeExe, "MZ", "utf8");
    const cfg = { ...structuredClone(DEFAULT_CONFIG), musePath: fakeExe };
    const adapter = createAdapter("muse");
    const fresh = adapter.buildDirectLaunch!({ cfg, home: root, cwd: "D:\\no-such-ws", continueLast: false });
    expect(fresh.cmd).toEqual([fakeExe]);
    expect(fresh.args[0]).toBe("--yolo");
    expect(fresh.args).not.toContain("--disable-sandbox");
    expect(fresh.args).not.toContain("resume");

    // 有历史工作区：XDG_DATA_HOME 下放一条 metadata 匹配的会话
    const dataHome = join(root, "xdata");
    const sid = "01900000-0000-7000-8000-000000000002";
    mkdirSync(join(dataHome, "muse", "sessions", "2026", "12", "10", sid), { recursive: true });
    writeFileSync(join(dataHome, "muse", "sessions", "2026", "12", "10", sid, "session.jsonl"), fixtureSessionJsonl(), "utf8");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataHome;
    try {
      const resumed = adapter.buildDirectLaunch!({ cfg, home: root, cwd: "C:\\ws-probe", continueLast: true });
      expect(resumed.args).toContain("resume");
      expect(resumed.args).toContain("--last");
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prev;
    }
    expect(() => adapter.buildDirectLaunch!({ cfg: { ...cfg, musePath: join(root, "missing.exe") }, home: root, cwd: root, continueLast: false }))
      .toThrow(/不存在/);
  });

  test("agy/claude 直启构建可用（假二进制路径）", () => {
    const root = mkTmp("direct-others-");
    const fakeExe = join(root, "fake.exe");
    writeFileSync(fakeExe, "MZ", "utf8");
    const agy = createAdapter("agy").buildDirectLaunch!({
      cfg: { ...structuredClone(DEFAULT_CONFIG), agyPath: fakeExe }, home: root, cwd: root, continueLast: true,
    });
    expect(agy.cmd).toEqual([fakeExe]);
    expect(agy.args).toContain("--dangerously-skip-permissions");
    expect(agy.args).toContain("--resume");

    const cl = createAdapter("claude").buildDirectLaunch!({
      cfg: { ...structuredClone(DEFAULT_CONFIG), claudePath: fakeExe }, home: root, cwd: root, continueLast: true,
    });
    expect(cl.cmd).toEqual([fakeExe]);
    expect(cl.args).toContain("--dangerously-skip-permissions");
    expect(cl.args).toContain("--continue");
  });
});

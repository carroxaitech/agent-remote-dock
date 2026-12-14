import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMuseAdapter } from "../src/adapters/muse";
import { driveMuseQuestionDecision, matchesMuseSettlement, parseMuseQuestions, planMuseQuestionKeys } from "../src/adapters/muse/muse-decisions";
import { MuseTranscriptReader } from "../src/adapters/muse/muse-transcript";
import { formatMuseTool } from "../src/adapters/muse/muse-tool-format";
import { DEFAULT_CONFIG } from "../src/config";
import { runDir } from "../src/paths";
import { BlockEngine } from "../src/session/block-engine";
import { DecisionManager } from "../src/session/decisions";
import { InputHandler } from "../src/session/input";
import { cleanupOrphanRuns, markSessionRun } from "../src/session/plugin";
import { TerminalQuestions } from "../src/session/terminal-questions";
import { cleanupDir, tmpDir } from "./util";

const dirs: string[] = [];
const temp = () => { const dir = tmpDir("muse-life"); dirs.push(dir); return dir; };
afterEach(() => { while (dirs.length) cleanupDir(dirs.pop()!); });

test("串行提交：长短消息不串联，拒绝的任务不阻塞后续，结束后不发回车", async () => {
  const output: string[] = [];
  const input = new InputHandler({ write: s => output.push(s), delayForText: t => t.length });
  const long = "A".repeat(32);
  await Promise.all([input.handleText(long), input.handleText("X", true, () => false).catch(() => {}), input.handleText("B")]);
  expect(output).toEqual([long, "\r", "B", "\r"]);
  const stop = input.handleText("C");
  input.dispose();
  await expect(stop).rejects.toThrow();
  expect(output.at(-1)).toBe("C");
});

test("守护重启保留活跃宿主；合并环境后定位自定义日志且不生成认证副本", () => {
  const home = temp();
  const configHome = join(home, "cfg");
  const data = join(home, "custom");
  const sid = "mock-session";
  const logDir = join(data, "2026", "12", "14", sid);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "session.jsonl"), "");
  const exe = join(home, "mock.exe");
  writeFileSync(exe, "");
  const adapter = createMuseAdapter();
  markSessionRun(sid, home);
  const prepared = adapter.prepareSession({ sessionId: sid, home, cwd: home, product: null, continueLast: false,
    config: { ...DEFAULT_CONFIG, musePath: exe, env: { XDG_CONFIG_HOME: configHome, MUSE_SESSIONS_DIR: data } },
    baseEnv: { XDG_CONFIG_HOME: "old", MUSE_THREAD_ID: "remove" }, hookToken: "x", hookBaseUrl: "http://127.0.0.1:1/hook/x", hookPort: 1 });
  expect(prepared.env.XDG_CONFIG_HOME).toBe(configHome);
  expect(prepared.env.MUSE_THREAD_ID).toBeUndefined();
  expect(adapter.normalizeHookEvent("SessionStart", { session_id: sid }).body.transcript_path).toBe(join(logDir, "session.jsonl"));
  expect(cleanupOrphanRuns(home, new Set())).toEqual([]);
  expect(existsSync(join(runDir(sid, home), "muse-hooks.json"))).toBe(true);
  expect(existsSync(join(runDir(sid, home), "muse-config"))).toBe(false);
  prepared.cleanup();
});

const qs = parseMuseQuestions([{ id: "q", question: "颜色", selection: { mode: "multiple", min_selections: 2, max_selections: 2 }, options: ["红", "绿", "蓝"] }]);
const q = qs[0]!;
const card = { kind: "question" as const, toolName: "request_user_input", title: "Muse", inputPreview: "颜色", questions: qs, viaTerminal: true };
const answer = { action: "answer" as const, answers: { q: ["红", "蓝"] } };

test("原生多选边界、备注、真实回答匹配与 find/replace 差异", () => {
  expect(q.multiSelect).toBe(true);
  expect(planMuseQuestionKeys(q, ["红"], false)).toEqual([]);
  expect(planMuseQuestionKeys(q, ["红", "蓝", "绿"], false)).toEqual([]);
  expect(planMuseQuestionKeys(q, answer.answers.q, false, "备注").slice(-3)).toEqual(["\t", "备注", "\r"]);
  expect(planMuseQuestionKeys(q, answer.answers.q, false, "a\rb")).toEqual([]);
  expect(matchesMuseSettlement(qs, answer, [{id: "q", selected_labels: ["蓝", "红"]}])).toBe(true);
  expect(matchesMuseSettlement(qs, answer, [{id: "q", selected_labels: ["红", "绿"]}])).toBe(false);
  expect(formatMuseTool("edit_file", { path: "x", find: "a", replace: "b" }).diff?.[0]?.before).toBe("a");
});

test("弹窗不匹配时拒绝按键；等待真实落定、阻止抢答、区分中断", async () => {
  const writes: string[] = [];
  const context = { writePty: (s: string) => { writes.push(s); }, getApplicationCursorKeys: () => false, getScreenText: async () => "普通提示符" };
  const sent = await driveMuseQuestionDecision({ ...card, decisionId: "1", createdAt: 1, canAllowSession: false }, answer, context, async () => {});
  expect(sent.ok).toBe(false);
  expect(writes).toEqual([]);
  const engine = new BlockEngine({cwd: temp()});
  const closed: string[] = [];
  const decisions = new DecisionManager({ engine, cwd: temp(), onDecisionClosed: (_, outcome, by) => closed.push(`${by}:${outcome}`) });
  const coordinator = new TerminalQuestions(decisions, engine, { ...createMuseAdapter(), driveLocalDecision: async () => ({ok:true}) }, () => context);
  coordinator.open("p", card);
  const id = decisions.pendingDecisions()[0]!.decisionId;
  expect(decisions.respond(id, answer).ok).toBe(true);
  const ack = coordinator.waitFor(id)!;
  expect(decisions.respond(id, answer).ok).toBe(false);
  expect(decisions.pendingCount).toBe(1);
  coordinator.settle({promptId:"p",outcome:"answered",answers:[{id:"q", selected_labels:["蓝", "红"]}]});
  expect((await ack).ok).toBe(true);
  coordinator.open("p2", card);
  coordinator.settle({promptId:"p2",outcome:"interrupted"});
  expect(closed).toEqual(["phone:answered", "system:cancelled"]);
  engine.dispose();
});

test("异步多题按原生独立回答开卡；空闲和工作中两条落定路径都收口", () => {
  const file = join(temp(), "session.jsonl");
  const add = (event: unknown) => appendFileSync(file, JSON.stringify({payload:{kind:"run",event}})+"\n");
  add({kind:"assistant_tool_calls_committed",tool_calls:[{name:"request_user_input_async",call_id:"a",args:JSON.stringify({questions:[{question:"Q1",options:["A","B"]},{question:"Q2"}]})}]});
  const reader = new MuseTranscriptReader(file);
  expect(reader.readNew().prompts).toBeUndefined();
  add({kind:"tool_result_batch_committed",results:[{tool_call_id:"a",text:'{"status":"accepted"}'}]});
  expect(reader.readNew().prompts?.map(q=>q.promptId)).toEqual(["a:0","a:1"]);
  add({kind:"started",prompt:"Question: Q1\nAnswer: B"});
  add({kind:"inbox_item_drained",delivery_snapshot:{body:"Question: Q2\nAnswer: hello"}});
  expect(reader.readNew().promptSettled?.map(r=>r.promptId)).toEqual(["a:0","a:1"]);
});

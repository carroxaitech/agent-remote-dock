import type { Decision, DecisionAnswer } from "@carroxdock/shared";
import { keySequence } from "../../session/input";
import type { DecisionPtyContext } from "../types";

type Question = NonNullable<Decision["questions"]>[number];
function record(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function text(v: unknown): string { return typeof v === "string" ? v : ""; }
function limit(v: unknown): number | undefined { return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined; }

/** 阻塞提问和异步提问共用字段归一化；缺少选项的异步题保留自由输入入口。 */
export function parseMuseQuestions(raw: unknown, asynchronous = false): Question[] {
  if (!Array.isArray(raw)) return [];
  const questions: Question[] = [];
  for (const q of raw) {
    if (!record(q)) return [];
    const question = text(q.question ?? q.prompt);
    const selection = record(q.selection) ? q.selection : {};
    const multiple = selection.mode === "multiple" || q.multiSelect === true || q.multi_select === true || q.multiple === true;
    const choices = q.options ?? q.choices;
    const options = Array.isArray(choices) ? choices.map(o => {
      if (!record(o)) return { label: text(o) };
      return { label: text(o.label ?? o.text), ...(text(o.description) ? { description: text(o.description) } : {}) };
    }) : [];
    if (!question || (!options.length && !asynchronous) || options.some(o => !o.label)) return [];
    const min = limit(selection.min_selections ?? selection.minSelections);
    const max = limit(selection.max_selections ?? selection.maxSelections);
    questions.push({ question, multiSelect: multiple, options,
      ...(text(q.id) ? { id: text(q.id) } : {}), ...(text(q.header) ? { header: text(q.header) } : {}),
      ...(min ? { minSelections: min } : {}), ...(max ? { maxSelections: max } : {}),
    });
  }
  return questions;
}

export function buildMuseQuestionDecision(raw: unknown): Omit<Decision, "decisionId" | "createdAt" | "canAllowSession"> | null {
  if (!record(raw)) return null;
  const questions = parseMuseQuestions(raw.questions ?? [raw]);
  if (!questions.length) return null;
  return { kind: "question", toolName: "request_user_input", title: questions.length > 1 ? `Muse 提问（${questions.length} 题）` : "Muse 提问",
    inputPreview: questions.map(q => q.question).join("\n"), questions, viaTerminal: true };
}

/** 按界面行定位。多选行的 Enter 是反选，必须移至 Submit answer 后再提交。 */
export function planMuseQuestionKeys(q: Pick<Question, "multiSelect" | "options" | "minSelections" | "maxSelections">,
  labels: string[], appCursor: boolean, note = ""): string[] {
  const indexes = validatedRows(q, labels, note);
  if (!indexes.length) return [];
  const seq: string[] = [];
  let row = 1;
  const move = (target: number) => { while (row < target) { seq.push(keySequence("down", appCursor)); row++; } };
  for (const idx of indexes) { move(idx); if (q.multiSelect) seq.push(" "); }
  if (q.multiSelect && !note) move(q.options.length + 2);
  if (note) seq.push("\t", note);
  seq.push("\r");
  return seq;
}

function validatedRows(q: Pick<Question, "multiSelect" | "options" | "minSelections" | "maxSelections">, labels: string[], note: string): number[] {
  const other = !q.multiSelect && labels.length === 1 && labels[0] === "None of the above";
  const indexes = other ? [q.options.length] : [...new Set(labels.map(label => q.options.findIndex(o => o.label === label)))].sort((a, b) => a - b);
  if (indexes.length !== labels.length || indexes.some(i => i < 0) || indexes.length < (q.minSelections ?? 1) ||
      indexes.length > (q.multiSelect ? q.maxSelections ?? q.options.length : 1) || !safeNote(note)) return [];
  return indexes.map(i => i + 1);
}

export function matchesMuseSettlement(questions: Question[], answer: Extract<DecisionAnswer, { action: "answer" }>, actual: unknown[]): boolean {
  return actual.length === questions.length && questions.every((q, i) => {
    const raw = q.id ? actual.find(a => record(a) && a.id === q.id) : actual[i];
    if (!record(raw)) return false;
    const key = q.id ?? q.question;
    const labels = answer.answers[key] ?? [];
    const selected = Array.isArray(raw.selected_labels) ? raw.selected_labels : [raw.selected_label ?? raw.free_text];
    return labels.length === selected.length && labels.every(l => selected.includes(l)) &&
      (answer.notes?.[key] ?? "") === (raw.note ?? "");
  });
}

export function museSubmitDelay(length: number): number {
  return Math.min(4000, Math.max(200, 200 + Math.floor(length * 1.2)));
}

function safeNote(v: string): boolean { return v.length <= 500 && !/[\x00-\x1f\x7f-\x9f]/.test(v); }
const compact = (s: string) => s.replace(/\s+/g, "");
const invalid = { ok: false, error: "dialog_changed" };

/** 只在匹配的界面上发键；每步重新读取，PC 抢答、弹窗消失、选择数不合规均停止。 */
export async function driveMuseQuestionDecision(decision: Decision, answer: DecisionAnswer, ctx: DecisionPtyContext,
  sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<{ ok: boolean; error?: string }> {
  const questions = decision.questions ?? [];
  if (answer.action !== "answer" || !questions.length) return invalid;
  const read = async () => (await ctx.getScreenText()).trim();
  const send = async (key: string) => { ctx.writePty(key); await sleep(115); };
  const down = keySequence("down", ctx.getApplicationCursorKeys());
  if (!decision.asynchronous) return drivePage(decision, answer, ctx, sleep);
  if (questions.length !== 1) return invalid;
  const q = questions[0]!;
  const labels = answer.answers[q.id ?? q.question] ?? [];
  await sleep(120);
  if (labels.length !== 1) return invalid;
  const label = labels[0]!;
  const index = q.options.findIndex(o => o.label === label);
  const target = index < 0 ? q.options.length : index;
  if (!safeNote(label) || !label.trim()) return invalid;
  if (/ctrl\+q to answer/i.test(await read())) await send("\x11");
  for (let i = 0; i < 3; i++) {
    const page = (await read()).split("? Question ").at(-1)!;
    if (!page.includes("ctrl+x ignore") || compact(page).includes(compact(q.question))) break;
    if (!page.includes("Tab next")) return invalid;
    await send("\t");
  }
  for (let pos = 0; pos <= target; pos++) {
    const view = (await read()).split("? Question ").at(-1)!;
    if (!view.includes("ctrl+x ignore") || !compact(view).includes(compact(q.question))) return invalid;
    if (index < 0 && pos === target) {
      const input = (s: string) => s.split("\n").map(l => l.trim().match(/^[❯>›⟩]\s+(.*)$/)?.[1]).filter(Boolean).at(-1);
      if (input(view) !== "Type your answer") return invalid;
      await send(label);
      // 自由文本走 Muse 输入法缓冲；过早的 Enter 会被当成换行。
      await sleep(museSubmitDelay(label.length));
      let matched = false;
      for (let n = 0; n < 10; n++) {
        const updated = await read();
        if (!updated.includes("ctrl+x ignore")) return invalid;
        if (input(updated) === label.trim()) { matched = true; break; }
        await sleep(90);
      }
      if (!matched) return invalid;
    } else if (!view.split("\n").some(line => line.trim() === `› ${q.options[pos]!.label}`)) return invalid;
    await send(pos === target ? "\r" : down);
  }
  return { ok: true };
}

interface PageState {
  cursor: number;
  checked: Set<number>;
  editing: boolean;
}

/** 只解析当前题的选项区域。窄窗口会折行，题干也可能已滚出可见区域。 */
function parsePage(view: string, q: Question, index: number, count: number): PageState | undefined {
  const normalized = compact(view);
  if (!/Esctointerrupt/i.test(normalized) || normalized.includes("Reviewanswersbeforesubmit")) return;
  if (count > 1 && !new RegExp(`^\\s*${index + 1}\\s+of\\s+${count}\\s*$`, "m").test(view)) return;
  const rows = [...view.matchAll(/^[ \t]*([>⟩❯›]?)[ \t]*(\d+)\.[ \t]*(?:\[([ xX])\][ \t]*)?([^\n]*)/gm)];
  const selected = rows.filter(m => m[1]).at(-1);
  if (!selected) return;
  const cursor = Number(selected[2]);
  const checked = new Set<number>();
  let matches = 0;
  for (let i = 0; i < q.options.length; i++) {
    const row = rows.filter(m => Number(m[2]) === i + 1).at(-1);
    if (!row) continue;
    if ((row[3] !== undefined) !== q.multiSelect) return;
    const end = rows[rows.indexOf(row) + 1]?.index ?? view.length;
    const body = compact(view.slice(row.index!, end)).replace(/^[>⟩❯›]?\d+\.(?:\[[xX]?\])?/, "");
    if (!body.startsWith(compact(q.options[i]!.label))) return;
    matches++;
    if (row[3]?.toLowerCase() === "x") checked.add(i + 1);
  }
  if (!normalized.includes(compact(q.question)) && (count === 1 || matches !== q.options.length)) return;
  if (q.multiSelect && (matches !== q.options.length || !normalized.includes("Submitanswer") ||
      rows.some(m => Number(m[2]) > q.options.length && m[3]?.toLowerCase() === "x"))) return;
  if (cursor === q.options.length + 1 && !compact(selected[4]!).startsWith("Noneoftheabove")) return;
  if (cursor === q.options.length + 2 && (!q.multiSelect || !compact(selected[4]!).startsWith("Submitanswer"))) return;
  if (cursor < 1 || cursor > q.options.length + (q.multiSelect ? 2 : 1)) return;
  return { cursor, checked, editing: normalized.includes("Note(optional):") };
}

export function museQuestionPage(view: string, questions: Question[]): number | undefined {
  const index = questions.findIndex((q, i) => parsePage(view, q, i, questions.length));
  return index === -1 ? undefined : index;
}

function reviewMatches(screen: string, questions: Question[], answers: Record<string, string[]>, notes: Record<string, string>): boolean {
  const review = compact(screen).split("Reviewanswersbeforesubmit");
  if (review.length < 2 || !review.at(-1)!.includes("Entertoeditorsubmit") ||
      !/^[ \t]*[>⟩❯›][ \t]*Submit answers[ \t]*$/m.test(screen)) return false;
  const summary = review.at(-1)!.split(/(?:>|⟩|❯|›)Submitanswers/)[0]!;
  let offset = 0;
  for (const q of questions) {
    const id = q.id ?? q.question;
    const selected = answers[id];
    if (!selected?.length) return false;
    const ordered = q.multiSelect ? q.options.filter(o => selected.includes(o.label)).map(o => o.label) : selected;
    const expected = compact(`${q.header ? `${q.header}:` : ""}${ordered.join(",")}${notes[id] ? `; note: ${notes[id]}` : ""}`);
    const pos = offset === 0 ? summary.indexOf(expected) : offset;
    if (pos < 0 || !summary.startsWith(expected, pos)) return false;
    offset = pos + expected.length;
  }
  return offset === summary.length;
}

/** 每次只驱动当前页。按键后只轮询，不重放按键；重试从屏幕上的光标和勾选状态开始。 */
async function drivePage(decision: Decision, answer: Extract<DecisionAnswer, { action: "answer" }>, ctx: DecisionPtyContext,
  sleep: (ms: number) => Promise<void>): Promise<{ ok: boolean; error?: string }> {
  const step = ctx.step;
  const questions = step?.questions ?? decision.questions!;
  const index = step?.index ?? 0;
  const q = questions[index]!;
  const id = q.id ?? q.question;
  const labels = answer.answers[id] ?? [];
  const note = answer.notes?.[id] ?? "";
  const fail = (error: string) => ({ ok: false, error });
  const wanted = new Set(validatedRows(q, labels, note));
  if (!wanted.size) return fail("选项数量、内容或备注无效");
  const last = index + 1 === questions.length;
  const needsReview = last && (questions.length > 1 || q.multiSelect || !!note);
  const review = (view: string) => needsReview && reviewMatches(view, questions,
    { ...step?.previous.answers, [id]: labels }, { ...step?.previous.notes, [id]: note });
  const next = (view: string) => !last && !!parsePage(view, questions[index + 1]!, index + 1, questions.length);
  // 限制等待次数，避免终端挂起或测试时虚拟时钟不前进。
  async function wait<T>(read: (view: string) => T | undefined, polls = 25): Promise<T | undefined> {
    for (let n = 0; n < polls; n++) {
      const value = read(await ctx.getScreenText());
      if (value !== undefined) return value;
      await sleep(60);
    }
    return undefined;
  }
  const page = (view: string) => parsePage(view, q, index, questions.length);
  const start = await wait(view => review(view) ? "review" as const : page(view));
  if (!start) return fail("未识别当前题，请核对终端页码");
  if (start === "review") { ctx.writePty("\r"); return { ok: true }; }
  let state = start;
  const sameMarks = (a: Set<number>, b: Set<number>) => a.size === b.size && [...a].every(n => b.has(n));
  const change = async (key: string, cursor: number, marks: Set<number>, editing = false) => {
    ctx.writePty(key);
    const updated = await wait(view => {
      const current = page(view);
      return current && current.cursor === cursor && sameMarks(current.checked, marks) && current.editing === editing ? current : undefined;
    });
    if (!updated) return false;
    state = updated;
    return true;
  };
  const move = async (target: number) => {
    while (target !== state.cursor) {
      const delta = Math.sign(target - state.cursor);
      if (!await change(keySequence(delta > 0 ? "down" : "up", ctx.getApplicationCursorKeys()), state.cursor + delta, state.checked)) return false;
    }
    return true;
  };
  if (state.editing) return fail("终端正在编辑备注，请先完成手动输入");
  if (q.multiSelect) {
    // 先取消多余勾选，再补缺失项，避免触及选择上限。
    const changes = [...[...state.checked].filter(n => !wanted.has(n)), ...[...wanted].filter(n => !state.checked.has(n))];
    for (const row of changes) {
      if (!await move(row)) return fail("等待选项定位超时");
      const marks = new Set(state.checked);
      if (marks.has(row)) marks.delete(row); else marks.add(row);
      if (!await change(" ", row, marks)) return fail(`未确认第 ${row} 项的勾选状态`);
    }
  }
  const target = q.multiSelect && !note ? q.options.length + 2 : [...wanted][0]!;
  if (!await move(target)) return fail("等待提交位置超时");
  if (note) {
    if (!await change("\t", target, state.checked, true)) return fail("备注框未就绪");
    ctx.writePty(note);
    await sleep(museSubmitDelay(note.length));
    if (!await wait(view => {
      const current = page(view);
      return current?.editing && compact(view).includes(`Note(optional):${compact(note)}`) ? current : undefined;
    })) return fail("备注内容未确认");
  }
  ctx.writePty("\r");
  if (!last) {
    if (!await wait(view => next(view) ? true : undefined, 55)) return fail(`等待第 ${index + 2} 题就绪超时`);
  } else if (needsReview) {
    if (!await wait(view => review(view) ? true : undefined, 55)) return fail("复核页面未就绪或答案与选项不一致");
    ctx.writePty("\r");
  }
  return { ok: true };
}

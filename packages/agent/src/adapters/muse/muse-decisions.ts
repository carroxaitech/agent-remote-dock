/**
 * Muse CLI 提问交互的卡片转换与 ConPTY 按键驱动：
 * 经阶段 0 真机实测（muse 1.4.28 TUI 提问弹窗）：
 * - 选项逐行编号，首项默认高亮（⟩ 标记）；↑/↓ 移动，Enter 选中
 * - 弹窗底部提示 "Enter to select · ↑/↓ to move · Tab for an optional note · Esc to interrupt"
 * - 选项末尾自动附加 "None of the above"（自定义文本走此项 + Tab 备注框输入）
 * 注意 Esc 在 muse 中是中断整轮运行，不可作跳过键（与 agy 不同）。
 */
import type { Decision, DecisionAnswer } from "@carroxdock/shared";
import { keySequence } from "../../session/input";
import type { DecisionPtyContext } from "../types";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

export const MUSE_QUESTION_TOOLS = new Set(["request_user_input", "ask_question", "AskUserQuestion"]);

function parseOptions(raw: unknown): Array<{ label: string; description?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((o) => {
      if (typeof o === "string") return { label: o };
      if (isRec(o) && typeof o.label === "string") {
        return { label: o.label, ...(typeof o.description === "string" ? { description: o.description } : {}) };
      }
      if (isRec(o) && typeof o.text === "string") return { label: o.text };
      return null;
    })
    .filter((x): x is { label: string; description?: string } => x !== null && x.label.length > 0);
}

export function buildMuseQuestionDecision(toolInput: unknown): Omit<Decision, "decisionId" | "createdAt" | "canAllowSession"> | null {
  if (!isRec(toolInput)) return null;
  let questions: Array<{ question: string; header?: string; multiSelect: boolean; options: Array<{ label: string; description?: string }> }> = [];

  if (Array.isArray(toolInput.questions) && toolInput.questions.length > 0) {
    questions = toolInput.questions
      .filter(isRec)
      .map((q) => ({
        question: String(q.question ?? q.prompt ?? ""),
        ...(str(q.header) ? { header: str(q.header) } : {}),
        multiSelect: q.multiSelect === true || q.multi_select === true || q.multiple === true,
        options: parseOptions(q.options ?? q.choices),
      }))
      .filter((q) => q.question.length > 0 && q.options.length > 0);
  } else {
    const question = str(toolInput.question) ?? str(toolInput.prompt);
    const options = parseOptions(toolInput.options ?? toolInput.choices);
    if (question && options.length > 0) {
      questions = [{
        question,
        ...(str(toolInput.header) ? { header: str(toolInput.header) } : {}),
        multiSelect: toolInput.multiSelect === true || toolInput.multi_select === true || toolInput.multiple === true,
        options,
      }];
    }
  }

  if (questions.length === 0) return null;
  const title = questions.length > 1 ? `Muse 提问（${questions.length} 题）` : "Muse 提问";
  return {
    kind: "question",
    toolName: "request_user_input",
    title,
    inputPreview: questions.map((q) => q.question).join("\n"),
    questions,
    viaTerminal: true,
  };
}

/** 计算单道题要发往 ConPTY 的按键步骤（纯函数，便于单元测试） */
export function planMuseQuestionKeys(
  q: { multiSelect: boolean; options: Array<{ label: string }> },
  selectedLabels: string[],
  appCursor: boolean,
): string[] {
  const down = keySequence("down", appCursor);
  const seq: string[] = [];
  const labels = selectedLabels.map((s) => s.trim()).filter(Boolean);

  const matchedIndices: number[] = [];
  const customTexts: string[] = [];
  for (const label of labels) {
    const idx = q.options.findIndex((o) => o.label === label);
    if (idx >= 0) matchedIndices.push(idx);
    else customTexts.push(label);
  }

  if (!q.multiSelect) {
    if (matchedIndices.length > 0) {
      const idx = matchedIndices[0]!;
      for (let i = 0; i < idx; i++) seq.push(down);
      seq.push("\r");
      return seq;
    }
    if (customTexts.length > 0) {
      // 自定义文本：下移 options.length 次落到自动附加的 "None of the above"，Enter 后 Tab 聚焦备注框输入
      for (let i = 0; i < q.options.length; i++) seq.push(down);
      seq.push("\r");
      seq.push("\t");
      seq.push(customTexts[0]!);
      seq.push("\r");
      return seq;
    }
    // 空答案兜底：直接 Enter 选中默认首项（Esc 在 muse 中会中断整轮运行，不可使用）
    seq.push("\r");
    return seq;
  }

  // 多选：按升序定位并以 Space 勾选，最后 Enter 提交（镜像 agy 驱动，待真机冒烟复核）
  const sorted = [...new Set(matchedIndices)].sort((a, b) => a - b);
  let cursor = 0;
  for (const idx of sorted) {
    while (cursor < idx) {
      seq.push(down);
      cursor++;
    }
    seq.push(" ");
  }
  seq.push("\r");
  return seq;
}

export async function driveMuseQuestionDecision(
  decision: Decision,
  answer: DecisionAnswer,
  ctx: DecisionPtyContext,
  sleepFn: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
): Promise<{ ok: boolean; error?: string }> {
  if (answer.action !== "answer") return { ok: false, error: "unsupported_action" };
  const questions = decision.questions ?? [];
  if (questions.length === 0) return { ok: false, error: "no_questions" };

  await sleepFn(150);
  const appCursor = ctx.getApplicationCursorKeys();

  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi]!;
    const picked = answer.answers[q.question] ?? Object.values(answer.answers)[qi] ?? [];
    const keys = planMuseQuestionKeys(q, picked, appCursor);
    for (const k of keys) {
      ctx.writePty(k);
      await sleepFn(k.length > 2 ? 120 : 80);
    }
    if (qi + 1 < questions.length) {
      await sleepFn(300);
    }
  }
  return { ok: true };
}

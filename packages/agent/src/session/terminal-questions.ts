import type { Decision, DecisionAnswer } from "@carroxdock/shared";
import type { AgentAdapter, DecisionPtyContext, QuestionAnswer } from "../adapters/types";
import type { BlockEngine } from "./block-engine";
import type { DecisionManager } from "./decisions";
import type { PromptSettlement } from "./jsonl-reader";

type QuestionCard = Omit<Decision, "decisionId" | "createdAt" | "canAllowSession">;
type Result = { ok: boolean; code?: string; message?: string };
interface Active {
  id: string;
  card: QuestionCard;
  index: number;
  previous: QuestionAnswer;
  stepped: boolean;
  submitted?: QuestionAnswer;
  manualEnter?: boolean;
}
interface Attempt {
  id: string;
  result: Promise<Result>;
  finish: (result: Result) => void;
  timer: ReturnType<typeof setTimeout>;
  answer: QuestionAnswer;
}

/** 一组原生提问共用 promptId，每一页都有独立的 decisionId，旧按钮不能驱动下一页。 */
export class TerminalQuestions {
  private readonly active = new Map<string, Active>();
  private attempt?: Attempt;
  constructor(private readonly decisions: DecisionManager, private readonly engine: BlockEngine,
    private readonly adapter: AgentAdapter, private readonly context: () => DecisionPtyContext | null) {}

  get driving(): boolean { return !!this.attempt; }
  waitFor(id: string): Promise<Result> | undefined { return this.attempt?.id === id ? this.attempt.result : undefined; }

  open(key: string, card: QuestionCard): void {
    if (!this.adapter.driveLocalDecision || this.active.has(key)) return;
    const stepped = !!this.adapter.questionPage && !card.asynchronous && (card.questions?.length ?? 0) > 1;
    const pending: Active = { id: "", card, index: 0, stepped, previous: { action: "answer", answers: {} } };
    this.active.set(key, pending);
    this.show(pending);
    if (!card.asynchronous) this.engine.setPhaseExternal("waiting_decision");
  }

  private show(pending: Active): void {
    const { card, index, stepped } = pending;
    const questions = card.questions ?? [];
    const q = questions[index];
    const page = stepped && q ? {
      ...card, title: `${this.adapter.displayName} 提问（第 ${index + 1}/${questions.length} 题）`,
      questions: [q], inputPreview: q.question,
    } : card;
    const id = this.decisions.openLocal(page, answer => {
      if (answer.action !== "answer") return { ok: false, code: "invalid" };
      const ctx = this.context();
      if (!ctx || this.attempt) return { ok: false, code: "busy" };
      const merged = stepped ? this.mergePage(pending, answer) : answer;
      if (!merged) return { ok: false, code: "invalid" };
      const deferred = Promise.withResolvers<Result>();
      const attempt: Attempt = { id, answer: merged, result: deferred.promise, finish: deferred.resolve,
        timer: setTimeout(() => this.fail(attempt, "等待终端确认超时"), 11000) };
      this.attempt = attempt;
      const decision = this.decisions.pendingDecisions().find(d => d.decisionId === id)!;
      const valid = () => this.attempt === attempt && this.decisions.isLocalOpen(id);
      void this.adapter.driveLocalDecision!(decision, answer, {
        ...ctx,
        ...(stepped ? { step: {
          questions, index, previous: pending.previous,
          submitted: () => { if (valid()) pending.submitted = merged; },
        } } : {}),
        getScreenText: async () => {
          if (!valid()) throw new Error("提问已失效");
          return ctx.getScreenText();
        },
        writePty: data => {
          if (!valid()) throw new Error("提问已失效");
          ctx.writePty(data);
        },
      }).then(r => {
        if (!valid()) return;
        if (!r.ok) { this.fail(attempt, r.error); return; }
        // 只有驱动确认下一题的画面后才收起当前卡；末题由真实落定事件结束。
        if (stepped && index + 1 < questions.length) {
          pending.previous = merged;
          this.complete(attempt, { ok: true });
          this.advance(pending, "phone");
        }
      }).catch(() => this.fail(attempt));
      return { ok: true, awaitSettlement: true };
    });
    pending.id = id;
  }

  private mergePage(pending: Active, answer: QuestionAnswer): QuestionAnswer | undefined {
    const q = pending.card.questions![pending.index]!;
    const key = q.id ?? q.question;
    const labels = answer.answers[key];
    if (!Array.isArray(labels) || !labels.length) return undefined;
    return { action: "answer", answers: { ...pending.previous.answers, [key]: labels },
      notes: { ...pending.previous.notes, [key]: answer.notes?.[key] ?? "" } };
  }

  private advance(pending: Active, by: "phone" | "pc"): void {
    this.decisions.closeLocal(pending.id, "answered", by);
    pending.index++;
    delete pending.submitted;
    delete pending.manualEnter;
    this.show(pending);
  }

  /** 低频补读：上次提交超时后才出现的下一页，不应要求再按一次 Enter。 */
  observePage(read: () => string): void {
    if (this.attempt || !this.adapter.questionPage) return;
    for (const pending of this.active.values()) {
      if (!pending.stepped || (!pending.submitted && !pending.manualEnter)) continue;
      const page = this.adapter.questionPage(read(), pending.card.questions!);
      if (page !== pending.index + 1) continue;
      if (pending.submitted) pending.previous = pending.submitted;
      this.advance(pending, pending.submitted ? "phone" : "pc");
    }
  }

  private complete(a: Attempt, result: Result): void {
    clearTimeout(a.timer);
    this.attempt = undefined;
    a.finish(result);
  }
  private fail(a: Attempt, error?: string): void {
    if (this.attempt !== a) return;
    const pending = [...this.active.values()].find(p => p.id === a.id);
    const prefix = pending?.stepped ? `第 ${pending.index + 1}/${pending.card.questions!.length} 题：` : "";
    const reason = !error || error === "dialog_changed" ? "未确认当前选项" : error;
    this.complete(a, { ok: false, code: "busy", message: `${prefix}${reason}，请检查终端或重试当前题。` });
  }
  cancelDrive(): void { if (this.attempt) this.fail(this.attempt, "终端已接管"); }

  settle({ promptId, outcome, answers }: PromptSettlement): void {
    const pending = this.active.get(promptId);
    if (!pending) return;
    this.active.delete(promptId);
    const attempt = this.attempt?.id === pending.id ? this.attempt : undefined;
    const answered = outcome === "answered" || outcome === "clarified";
    const confirmed = !!attempt && answered && (!this.adapter.matchesSettlement ||
      this.adapter.matchesSettlement(pending.card.questions ?? [], attempt.answer, answers ?? []));
    if (attempt) this.complete(attempt, confirmed ? { ok: true } : { ok: false, code: "decision_closed" });
    this.decisions.closeLocal(pending.id, answered ? "answered" : outcome === "timeout" ? "timeout" : "cancelled",
      confirmed ? "phone" : answered ? "pc" : "system");
    if (!this.decisions.pendingDecisions().some(d => !d.asynchronous) && this.engine.state.phase === "waiting_decision") this.engine.setPhaseExternal("thinking");
  }

  /** 非自动输入后只观察当前页，绝不代替用户发送按键。 */
  noteManualInput(key: string, view: string): void {
    this.cancelDrive();
    for (const pending of this.active.values()) {
      if (!pending.stepped) continue;
      delete pending.submitted;
      pending.manualEnter = key.includes("\r");
    }
    if (!key.includes("\x18") || !view.includes("ctrl+x ignore")) return;
    const page = view.split("? Question ").at(-1)!;
    for (const [promptId, pending] of this.active) {
      const q = pending.card.questions?.[0];
      if (!pending.card.asynchronous || !q || !page.includes(q.question)) continue;
      this.settle({ promptId, outcome: "cancelled" });
      break;
    }
  }

  reset(keepAsync = false): void {
    for (const [promptId, pending] of this.active) {
      if (keepAsync && pending.card.asynchronous) continue;
      this.settle({ promptId, outcome: "cancelled" });
    }
  }
}

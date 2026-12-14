/**
 * Muse CLI 对话日志增量读取器：
 * 解析 <XDG_DATA_HOME>/muse/sessions/YYYY/MM/DD/<session_id>/session.jsonl，
 * 实现与 Claude JsonlReader / AgyTranscriptReader 完全一致的 TranscriptReader 接口。
 *
 * 实测日志结构（muse 1.4.28）：每行一条 envelope 记录，
 * payload.event.kind 区分事件：assistant_message_committed（phase=commentary 为过程旁白、无 phase 为最终回复）、
 * reasoning_summary_committed（思考摘要）、started（run 的首条 prompt）。
 * retained_frame 行内嵌 children[].record_json 子记录，需递归展开。
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { parseMuseQuestions } from "./muse-decisions";
import type { PromptRequest, HistoryItem, JsonlReadResult, TranscriptReader } from "../../session/jsonl-reader";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** 展开 retained_frame 的内嵌子记录，产出统一的 payload 对象序列 */
function* flattenRecords(obj: Record<string, unknown>): Generator<Record<string, unknown>> {
  yield obj;
  const children = obj.children;
  if (Array.isArray(children)) {
    for (const c of children) {
      if (!isRec(c) || typeof c.record_json !== "string") continue;
      try {
        const child: unknown = JSON.parse(c.record_json);
        if (isRec(child)) yield* flattenRecords(child);
      } catch { /* ignore */ }
    }
  }
}

interface MuseEventView {
  kind: string;
  event: Record<string, unknown>;
}

function eventView(rec: Record<string, unknown>): MuseEventView | null {
  const payload = isRec(rec.payload) ? rec.payload : null;
  if (!payload) return null;
  const event = isRec(payload.event) ? payload.event : {};
  const kind = str(event.kind) ?? str(payload.kind);
  if (!kind) return null;
  return { kind, event };
}

export class MuseTranscriptReader implements TranscriptReader {
  readonly path: string;
  private offset = 0;
  private partial: Buffer = Buffer.alloc(0);
  parseErrors = 0;
  sessionSummary: string | undefined;
  private emittedThinking = new Set<string>();
  private emittedText = new Map<string, string>();
  private emittedPrompts = new Set<string>();
  private emittedSettled = new Set<string>();
  private fallbackIndex = 0;
  private asyncCalls = new Map<string, PromptRequest>();
  private asyncPending = new Map<string, PromptRequest>();

  constructor(path: string) {
    this.path = path;
  }

  readNew(): JsonlReadResult {
    const out: JsonlReadResult = { assistantTexts: [], commands: [], thinking: [], order: [] };
    if (!this.path || !existsSync(this.path)) return out;

    let chunk: Buffer;
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return out; }
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        this.offset = 0;
        this.partial = Buffer.alloc(0);
        this.emittedText.clear();
        this.emittedThinking.clear();
        this.emittedPrompts.clear();
        this.emittedSettled.clear();
        this.asyncCalls.clear();
        this.asyncPending.clear();
      }
      if (size === this.offset) return out;
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, this.offset + got);
        if (n <= 0) break;
        got += n;
      }
      this.offset += got;
      chunk = this.partial.length ? Buffer.concat([this.partial, buf.subarray(0, got)]) : buf.subarray(0, got);
    } catch {
      return out;
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }

    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) {
        lines.push(chunk.subarray(start, i).toString("utf8"));
        start = i + 1;
      }
    }
    this.partial = Buffer.from(chunk.subarray(start));

    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let obj: unknown;
      try { obj = JSON.parse(t); } catch { this.parseErrors++; continue; }
      if (!isRec(obj)) continue;

      for (const rec of flattenRecords(obj)) {
        const view = eventView(rec);
        if (!view) continue;
        const { kind, event } = view;

        // 正在执行的轮次通过 inbox 投递，空闲时直接开始新一轮。
        if (kind === "started" || kind === "inbox_item_drained") {
          const delivered = isRec(event.delivery_snapshot) ? event.delivery_snapshot : undefined;
          const prompt = kind === "started" ? str(event.prompt) : str(delivered?.body);
          if (prompt && this.asyncPending.size) {
            for (const [promptId, pending] of this.asyncPending) {
              const q = pending.questions[0]!;
              const prefix = `Question: ${q.question}\nAnswer: `;
              if (!prompt.startsWith(prefix)) continue;
              this.asyncPending.delete(promptId);
              (out.promptSettled ??= []).push({ promptId, outcome: "answered", answers: [{ id: q.id, selected_label: prompt.slice(prefix.length) }] });
              break;
            }
          }
          if (!this.sessionSummary && prompt && !prompt.trim().startsWith("/")) {
            this.sessionSummary = prompt;
          }
          continue;
        }

        if (kind === "assistant_message_committed") {
          const text = str(event.text);
          if (!text || !text.trim()) continue;
          const mid = str(event.message_id) ?? str(event.provider_item_id) ?? `muse-msg-${++this.fallbackIndex}`;
          if (this.emittedText.get(mid) === text) continue;
          this.emittedText.set(mid, text);
          out.order.push({ kind: "text", index: out.assistantTexts.length });
          out.assistantTexts.push({ messageId: mid, text });
          continue;
        }

        // 异步题没有同步题的 requested/settled 事件：只在工具确认 accepted 后开卡。
        if (kind === "assistant_tool_calls_committed" && Array.isArray(event.tool_calls)) {
          for (const call of event.tool_calls.filter(isRec)) {
            if (call.name !== "request_user_input_async" || !str(call.call_id)) continue;
            try {
              const args = typeof call.args === "string" ? JSON.parse(call.args) : call.args;
              const questions = parseMuseQuestions(args?.questions, true);
              const promptId = String(call.call_id);
              if (questions.length && !this.emittedPrompts.has(promptId)) this.asyncCalls.set(promptId, { promptId, questions, asynchronous: true });
            } catch { /* 参数不完整时不产生错误卡片 */ }
          }
        }
        if (kind === "tool_result_batch_committed" && this.asyncCalls.size && Array.isArray(event.results)) {
          for (const result of event.results.filter(isRec)) {
            const id = str(result.tool_call_id);
            const pending = id && this.asyncCalls.get(id);
            if (!pending) continue;
            this.asyncCalls.delete(id);
            try { if (JSON.parse(String(result.text)).status !== "accepted") continue; } catch { continue; }
            this.emittedPrompts.add(id);
            // Ctrl+Q 界面每次只提交一道题，各自有独立的 Question/Answer 回执。
            pending.questions.forEach((question, i) => {
              const promptId = `${id}:${i}`;
              const item = { promptId, questions: [question], asynchronous: true };
              this.asyncPending.set(promptId, item);
              (out.prompts ??= []).push(item);
            });
          }
        }
        if (kind === "user_input_prompt_requested") {
          const promptId = str(event.prompt_id) ?? str(event.tool_call_id);
          if (promptId && !this.emittedPrompts.has(promptId) && !this.emittedSettled.has(promptId)) {
            const questions = parseMuseQuestions(event.questions);
            if (questions.length) {
              this.emittedPrompts.add(promptId);
              (out.prompts ??= []).push({ promptId, questions });
            }
          }
          continue;
        }
        if (kind === "user_input_prompt_settled") {
          const promptId = str(event.prompt_id) ?? str(event.tool_call_id);
          if (promptId && !this.emittedSettled.has(promptId)) {
            this.emittedSettled.add(promptId);
            (out.promptSettled ??= []).push({ promptId, outcome: str(event.outcome) ?? "cancelled",
              ...(Array.isArray(event.answers) ? { answers: event.answers } : {}) });
          }
          continue;
        }

        if (kind === "reasoning_summary_committed") {
          const text = str(event.text);
          if (!text || !text.trim()) continue;
          const mid = str(event.message_id) ?? `muse-msg-${++this.fallbackIndex}`;
          const idx = typeof event.summary_index === "number" ? event.summary_index : 0;
          const key = `${mid}:${idx}`;
          if (this.emittedThinking.has(key)) continue;
          this.emittedThinking.add(key);
          out.order.push({ kind: "thinking", index: out.thinking.length });
          out.thinking.push({ key, messageId: mid, text: text.trim() });
          continue;
        }
      }
    }
    return out;
  }

  readHistory(limit = 50): HistoryItem[] {
    if (!this.path || !existsSync(this.path)) return [];
    let raw = "";
    try { raw = readFileSync(this.path, "utf8"); } catch { return []; }
    const items: HistoryItem[] = [];
    const seenMsg = new Map<string, number>();
    const seenPrompts = new Set<string>();
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      let obj: unknown;
      try { obj = JSON.parse(t); } catch { continue; }
      if (!isRec(obj)) continue;
      for (const rec of flattenRecords(obj)) {
        const view = eventView(rec);
        if (!view) continue;
        const { kind, event } = view;
        if (kind === "started") {
          const prompt = str(event.prompt);
          if (!prompt) continue;
          if (!this.sessionSummary && !prompt.trim().startsWith("/")) this.sessionSummary = prompt;
          const promptId = str(event.run_id) ?? (isRec(rec.payload) ? str(rec.payload.run_id) : undefined) ?? str(event.id);
          if (promptId && seenPrompts.has(promptId)) continue;
          if (promptId) seenPrompts.add(promptId);
          items.push({ kind: "user", text: prompt });
        } else if (kind === "assistant_message_committed") {
          const text = str(event.text);
          const mid = str(event.message_id) ?? str(event.provider_item_id);
          if (!text || !text.trim()) continue;
          const previous = mid ? seenMsg.get(mid) : undefined;
          if (previous !== undefined) {
            items[previous] = { kind: "assistant", text, messageId: mid };
          } else {
            if (mid) seenMsg.set(mid, items.length);
            items.push({ kind: "assistant", text, ...(mid ? { messageId: mid } : {}) });
          }
        }
      }
    }
    // 先去重再截取，避免 retained 帧挤出其他历史。
    return limit > 0 ? items.slice(-limit) : [];
  }
}

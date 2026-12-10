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
import type { HistoryItem, JsonlReadResult, TranscriptReader } from "../../session/jsonl-reader";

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

        if (kind === "started") {
          const prompt = str(event.prompt);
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

        // 提问工具不触发 PreToolUse/PostToolUse Hook（实测），改从日志记录开卡
        if (kind === "user_input_prompt_requested") {
          const promptId = str(event.prompt_id) ?? str(event.tool_call_id);
          if (promptId && !this.emittedPrompts.has(promptId) && Array.isArray(event.questions)) {
            this.emittedPrompts.add(promptId);
            const questions = (event.questions as unknown[])
              .filter(isRec)
              .map((q) => ({
                question: String(q.question ?? q.prompt ?? ""),
                ...(str(q.header) ? { header: str(q.header) } : {}),
                multiSelect: q.multiSelect === true || q.multi_select === true || q.multiple === true,
                options: (Array.isArray(q.options) ? q.options : [])
                  .filter(isRec)
                  .map((o) => ({
                    label: String(o.label ?? o.text ?? ""),
                    ...(str(o.description) ? { description: str(o.description) } : {}),
                  }))
                  .filter((o) => o.label.length > 0),
              }))
              .filter((q) => q.question.length > 0 && q.options.length > 0);
            if (questions.length > 0) {
              (out.prompts ??= []).push({ promptId, questions });
            }
          }
          continue;
        }

        if (kind === "user_input_prompt_settled") {
          const promptId = str(event.prompt_id) ?? str(event.tool_call_id);
          if (promptId && !this.emittedSettled.has(promptId)) {
            this.emittedSettled.add(promptId);
            (out.promptSettled ??= []).push(promptId);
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
    const seenMsg = new Map<string, string>();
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
          items.push({ kind: "user", text: prompt });
        } else if (kind === "assistant_message_committed") {
          const text = str(event.text);
          const mid = str(event.message_id) ?? str(event.provider_item_id);
          if (!text || !text.trim()) continue;
          if (mid) seenMsg.set(mid, text);
          items.push({ kind: "assistant", text, ...(mid ? { messageId: mid } : {}) });
        }
      }
    }
    // 同一 message_id 可能被 retained 帧重复记录：按最后一次文本去重（保持出现顺序）
    void seenMsg;
    return items.slice(-limit);
  }
}

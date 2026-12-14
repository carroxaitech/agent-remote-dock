import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findMuseTranscriptPath, museWorkspaceHasHistory } from "../src/adapters/muse/muse-history";
import { MuseTranscriptReader } from "../src/adapters/muse/muse-transcript";
import { resolveMuse } from "../src/adapters/muse/muse-path";

describe("Muse 历史回归", () => {
  test("空配置回退到环境变量", () => {
    expect(resolveMuse({ configMusePath: " ", envMusePath: " muse ", exists: () => true, runVersion: () => undefined }).resolvedPath).toBe("muse");
  });

  test("遍历全部会话并隔离坏目录，按平台规则比较路径", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-history-"));
    try {
      const day = join(root, "2026", "01", "01");
      mkdirSync(day, { recursive: true });
      writeFileSync(join(root, "bad"), "坏目录");
      for (let i = 0; i < 45; i++) {
        const dir = join(day, `s${i}`);
        mkdirSync(dir);
        writeFileSync(join(dir, "session.jsonl"), JSON.stringify({ workspace_root: i === 0 ? "C:\\Work\\Project\\" : `/other/${i}` }));
      }
      expect(museWorkspaceHasHistory(root, "c:/work/project")).toBe(true);
      expect(museWorkspaceHasHistory(root, "/OTHER/1")).toBe(false);
      expect(findMuseTranscriptPath(root, "s0")).toBe(join(day, "s0", "session.jsonl"));
      expect(findMuseTranscriptPath(root, "../s0")).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("重复消息不会挤掉历史", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-transcript-"));
    try {
      const file = join(root, "session.jsonl");
      const record = (event: object) => ({ payload: { event } });
      const message = record({ kind: "assistant_message_committed", message_id: "a", text: "答复" });
      writeFileSync(file, [record({ kind: "started", run_id: "r", prompt: "提问" }), message, { children: Array.from({ length: 60 }, () => ({ record_json: JSON.stringify(message) })) }].map((item) => JSON.stringify(item)).join("\n"));
      expect(new MuseTranscriptReader(file).readHistory(2).map((item) => item.text)).toEqual(["提问", "答复"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

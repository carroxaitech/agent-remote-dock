import type { AgentKind } from "@carroxdock/shared";
import type { DockConfig } from "../config";
import type { LoadedProduct } from "../product";
import { createAgyAdapter } from "./agy";
import { claudeAdapter } from "./claude";
import { createMuseAdapter } from "./muse";
import type { AgentAdapter } from "./types";

export const ALL_AGENT_KINDS: readonly AgentKind[] = ["claude", "agy", "muse"] as const;

export function createAdapter(kind: AgentKind = "claude"): AgentAdapter {
  if (kind === "agy") return createAgyAdapter();
  if (kind === "muse") return createMuseAdapter();
  return claudeAdapter;
}

/** 宽松解析外部输入的内核名（大小写/空白不敏感），非法值返回 undefined */
export function parseAgentKind(raw: unknown): AgentKind | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  return (ALL_AGENT_KINDS as readonly string[]).includes(v) ? (v as AgentKind) : undefined;
}

export function resolveDefaultAgent(cfg: DockConfig, product: LoadedProduct | null = null): AgentKind {
  if (product?.product.agent) return product.product.agent;
  return cfg.defaultAgent ?? "claude";
}

export function listAvailableAgents(
  cfg: DockConfig,
  product: LoadedProduct | null = null,
): Array<{ kind: AgentKind; label: string }> {
  // 产品模式固定单一内核时只暴露产品指定的内核
  if (product?.product.agent) {
    const a = createAdapter(product.product.agent);
    return [{ kind: a.kind, label: a.displayName }];
  }
  const available: Array<{ kind: AgentKind; label: string }> = [];
  for (const kind of ALL_AGENT_KINDS) {
    const a = createAdapter(kind);
    if (a.checkBinary(cfg) === null) {
      available.push({ kind: a.kind, label: a.displayName });
    }
  }
  if (available.length === 0) {
    const def = createAdapter(resolveDefaultAgent(cfg, product));
    return [{ kind: def.kind, label: def.displayName }];
  }
  return available;
}

export function allNestedEnvKeys(): string[] {
  const keys = new Set<string>();
  for (const kind of ALL_AGENT_KINDS) {
    for (const k of createAdapter(kind).nestedEnvKeys()) keys.add(k);
  }
  return [...keys];
}

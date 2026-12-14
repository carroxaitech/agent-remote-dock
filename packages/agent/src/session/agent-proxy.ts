import { createConnection } from "node:net";
import { PROXY_ENV_NAMES } from "../profile";

const LOCAL_PROXY = "http://127.0.0.1:10808";
const CONNECT_TIMEOUT_MS = 800;
const LOOPBACK_BYPASS = ["localhost", "127.0.0.1", "::1"];
const ROUTING_KEYS = PROXY_ENV_NAMES.filter(name => name !== "NO_PROXY");

export function isProxyEnvName(name: string): boolean {
  return PROXY_ENV_NAMES.some(key => key === name.toUpperCase());
}

/** 按写入层规范化四个代理变量，避免大小写变体绕过覆盖顺序。 */
export function setAgentEnv(env: Record<string, string>, name: string, value: string): void {
  env[process.platform === "win32" && isProxyEnvName(name) ? name.toUpperCase() : name] = value;
}

/** 仅检测本地 TCP 监听；不发 HTTP 请求、不验证外网或代理出口。 */
export function probeProxyPort(port = 10808, timeoutMs = CONNECT_TIMEOUT_MS): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (reachable: boolean) => { socket.destroy(); resolve(reachable); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

/** Windows 的环境变量名不区分大小写；各层按顺序合并，后者覆盖前者。 */
export function windowsProxyEnv(...layers: ReadonlyArray<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer)) {
      if (value !== undefined && isProxyEnvName(name)) result[name.toUpperCase()] = value;
    }
  }
  return result;
}

/** 在 Agent 环境已经合并之后调用；不修改父进程环境或现有代理配置。 */
export async function withAgentProxy(
  env: Record<string, string>,
  opts: { clearProxyEnv?: boolean; platform?: NodeJS.Platform; probe?: () => Promise<boolean> } = {},
): Promise<Record<string, string>> {
  if ((opts.platform ?? process.platform) !== "win32") return env;
  const proxy = windowsProxyEnv(env);
  const out = Object.fromEntries(Object.entries(env).filter(([name]) => !isProxyEnvName(name)));
  if (!opts.clearProxyEnv && !ROUTING_KEYS.some(name => proxy[name]?.trim()) && await (opts.probe ?? probeProxyPort)()) {
    for (const name of ROUTING_KEYS) proxy[name] = LOCAL_PROXY;
    const bypass = (proxy.NO_PROXY ?? "").split(",").map(value => value.trim()).filter(Boolean);
    const present = new Set(bypass.map(value => value.toLowerCase()));
    proxy.NO_PROXY = [...bypass, ...LOOPBACK_BYPASS.filter(value => !present.has(value))].join(",");
  }
  return { ...out, ...proxy };
}

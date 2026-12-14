import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { buildLocalDirectCmdText, buildSessionCmdText } from "../src/daemon/launcher";
import { probeProxyPort, windowsProxyEnv, withAgentProxy } from "../src/session/agent-proxy";

const local = "http://127.0.0.1:10808";
const win = { platform: "win32" as const };

test("Windows 端口可达时只修改子进程副本，保留并补齐 NO_PROXY", async () => {
  const input = { PATH: "p", no_proxy: "intranet.example, LOCALHOST" };
  expect(await withAgentProxy(input, { ...win, probe: async () => true })).toEqual({
    PATH: "p", HTTP_PROXY: local, HTTPS_PROXY: local, ALL_PROXY: local,
    NO_PROXY: "intranet.example,LOCALHOST,127.0.0.1,::1",
  });
  expect(input).toEqual({ PATH: "p", no_proxy: "intranet.example, LOCALHOST" });
});

test("显式代理、Linux、Claude 清理策略都不探测或填充代理", async () => {
  const probe = async () => { throw new Error("不应探测"); };
  const explicit = { https_proxy: "http://my-proxy.invalid:9090", NO_PROXY: "localhost" };
  expect(await withAgentProxy(explicit, { ...win, probe })).toEqual({ HTTPS_PROXY: explicit.https_proxy, NO_PROXY: "localhost" });
  const linux = { Path: "p", ...explicit };
  expect(await withAgentProxy(linux, { platform: "linux", probe })).toBe(linux);
  expect(await withAgentProxy({ PATH: "p" }, { ...win, clearProxyEnv: true, probe })).toEqual({ PATH: "p" });
  expect(await withAgentProxy(explicit, { ...win, clearProxyEnv: true, probe })).toHaveProperty("HTTPS_PROXY", explicit.https_proxy);
});

test("端口不可达时保持已配置的旁路及其他变量，不注入代理", async () => {
  const env = { NO_PROXY: "intranet.example", KEEP: "v" };
  expect(await withAgentProxy(env, { ...win, probe: async () => false })).toEqual(env);
});

test("真实 TCP 探测识别运行中与关闭后的本地监听", async () => {
  const s = createServer(socket => socket.end());
  await new Promise<void>((resolve, reject) => { s.once("error", reject); s.listen(0, "127.0.0.1", resolve); });
  const address = s.address();
  if (!address || typeof address === "string") throw new Error("未分配测试端口");
  try { expect(await probeProxyPort(address.port)).toBe(true); }
  finally { await new Promise<void>((resolve, reject) => s.close(error => error ? reject(error) : resolve())); }
  expect(await probeProxyPort(address.port)).toBe(false);
});

test("本地直启与托管 Windows Terminal 命令显式传递代理，不依赖旧终端进程环境", async () => {
  const cfg = windowsProxyEnv({ https_proxy: "old", SECRET: "not exported" }, { HTTPS_PROXY: "http://localhost:1234" });
  const env = await withAgentProxy(cfg, win);
  const direct = buildLocalDirectCmdText({ cwd: "C:\\test", agentCmd: ["muse.exe"], agentArgs: [], extraEnv: env });
  const hosted = buildSessionCmdText({ cwd: "C:\\test", sessionId: "s", origin: "pc", continueLast: false, selfCmd: ["cdock.exe"], env });
  for (const cmd of [direct, hosted]) {
    expect(cmd).toContain("$env:HTTPS_PROXY='http://localhost:1234'");
    expect(cmd).not.toContain("SECRET");
  }
});

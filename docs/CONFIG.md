# 配置说明

程序运行时读取 `config.json`（产品模式下位于 `data/config.json`）。仓库与发布包中只提供 `config.json.example`，首次运行会自动复制生成实际配置文件；后续自更新不会覆盖已存在的 `config.json`。

## 完整示例

```json
{
  "hubUrl": "wss://dock.example.com/agent",
  "deviceToken": "replace-with-your-hub-device-token",
  "deviceName": "My-PC",
  "workDirs": [
    "D:\\Projects\\demo"
  ],
  "allowAnyDir": false,
  "defaultAgent": "claude",
  "claudePath": "",
  "agyPath": "",
  "agyModel": "",
  "musePath": "",
  "museArgs": [],
  "museModel": "",
  "launcher": "auto",
  "e2e": true,
  "updateMirror": ""
}
```

## 字段说明

| 字段 | 说明 |
|---|---|
| `hubUrl` | 自托管 Hub 的 Agent WebSocket 地址（`wss://<你的域名>/agent`） |
| `deviceToken` | 与 Hub 服务端 `DEVICE_TOKEN` 一致的接入令牌；留空时仅本地运行，不连接 Hub |
| `deviceName` | 手机端显示的设备名，留空自动取本机主机名 |
| `workDirs` | 允许从手机新建会话与浏览文件的常用工作目录列表（产品模式下改由 `launcher.config.ini` 管理） |
| `allowAnyDir` | 是否放开浏览本机任意目录（默认 `false`，敏感密钥路径始终硬拦截） |
| `defaultAgent` | 默认启动的 Agent 内核：`claude`（Claude Code）、`agy`（Antigravity CLI）或 `muse`（Muse Code）；也可在交互菜单按 `k`、或命令行 `cdock hub set --default-agent agy` 随时切换 |
| `claudePath` / `agyPath` | 可选：显式指定 `claude` 或 `agy` 可执行文件路径，留空自动探测 |
| `claudeArgs` / `agyArgs` | 可选：附加给底层 CLI 的额外参数数组（禁止传入与 `--dangerously-skip-permissions` 冲突的权限参数） |
| `musePath` | Muse 可执行路径；空值依次按 `CARROXDOCK_MUSE_PATH`、PATH、默认安装目录探测。Windows 推荐官方安装或原生 `.exe`。 |
| `museArgs` / `museModel` | 附加参数数组和默认模型。固定 `--yolo`（信任工作区、关闭审批与沙箱）。托管模式使用 `-c` 传入 Dock Hook 与 `mcpServers.cdock`，请勿重复设置相同项或禁用日志。 |
| `env` 中的 Muse 目录 | 支持 `XDG_CONFIG_HOME`、`XDG_DATA_HOME` 及优先级更高的 `MUSE_SESSIONS_DIR`。托管时先合并 `env` 和 `--env-file` 再定位；不复制 `auth.json`。已同时配置受管 Hook 文件和同名用户 Hook 的环境会明确拒绝覆盖。 |
| `agyModel` | 可选：为 `agy` 会话指定默认模型（对应 `--model <id>`），留空沿用 `agy` 自身默认设置 |
| `launcher` | 会话载体：Windows 支持 `auto` / `wt` / `pwsh` / `powershell`；Linux 支持 `auto`（优先 `tmux`，未装自动退回 `headless`）/ `tmux` / `headless` |
| `e2e` | 是否启用浏览器与本机端到端加密（默认 `true`） |
| `updateMirror` | 可选 GitHub 下载镜像前缀（如 `https://mirror.example.com/`）；留空时，已配置有效 Hub 会自动优先经 Hub `/updates/` 鉴权中转拉取，否则直连 GitHub 并自动识别 Windows 系统代理 |

## Agent 会话代理

Windows 下，本地直启和托管会话都会保留已设置的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`。三个变量都未设置时，Dock 在启动 Agent 前对 `127.0.0.1:10808` 做一次 TCP 探测（最多 800 毫秒）；端口可达即为子进程注入代理，并在 `NO_PROXY` 中保留原规则、加入本机回环地址。端口不可达不阻止启动。这个探测不检查代理的外网出口。

可在 `config.json` 的 `env` 中显式指定代理；托管会话的 `--env-file` 可覆盖它。Claude 产品 Profile 的 `clearProxyEnv` 继续生效，不触发自动注入。Linux 不自动探测。只对新的 Agent 子进程生效，不修改 Muse 原生设置、Windows 系统代理或 Hub / 飞书 / Telegram 的连接配置。

## 绑定应用与非交互配置（可选）

- 飞书与 Telegram 凭据可在启动菜单按 `m` 交互录入，或通过 `cdock channel set-feishu` / `cdock channel set-telegram` 非交互写入本地 `config.json` 的 `channels` 字段，无需手改 JSON。
- 常用目录与 Hub 配置同样支持独立命令（`cdock workdir`、`cdock hub set`），所有命令均不回显敏感令牌，守护进程 3 秒内自动热加载。

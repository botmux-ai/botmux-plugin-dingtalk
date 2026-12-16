# DingTalk 接入与运维

本文适用于独立 `@botmux-ai/plugin-dingtalk` 包。安装、迁移与限制总览见仓库根目录 [README](../README.md)。

## 接入顺序

1. 准备企业内部应用，启用机器人和 Stream 接收，并按回复场景申请主动单聊/群聊权限。
2. 准备已可非交互运行的 AI CLI、工作目录和未占用的专用 Core 端口。
3. 构建并安装插件，再启用 `dingtalk`。
4. 在宿主交互终端运行 `botmux dingtalk-plugin setup`，按提示输入配置；Client Secret 使用隐藏输入。
5. 等待 Stream 首连，使用预期管理员账号单聊机器人发送完整挑战码。
6. 启动或重启插件 service，并用 `botmux dingtalk-plugin status --json` 核对。

```bash
botmux plugin install /absolute/path/to/botmux-plugin-dingtalk --link
botmux plugin enable dingtalk
botmux dingtalk-plugin setup
botmux plugin service start dingtalk
botmux plugin service status
```

保存配置不表示真实平台收发已验证，也不应触发整个宿主的 daemon 重启。

## 配置与身份

每个连接配置包含 `clientId`、`corpId`、`robotCode`、`allowedUsers`、`admins`、群会话模式以及 `managedCore`。管理员必须同时位于允许名单中，不接受 `*` 通配授权，也不把第一条消息发送者自动设为管理员。

`secretFile` 与 `secretEnv` 必须且只能设置一个。secret 文件路径和环境变量值不会进入 Dashboard 摘要。不要通过 issue、截图、聊天记录或命令行参数分享 secret、挑战码和身份文件。

群聊默认 `per_user`：同群不同发送者使用不同路由；`shared` 只表示共享会话路由，不提供群内隐私。群内只有真实 `@机器人` 的消息才会被接纳。

## 启停与观察

整个插件的所有连接：

```bash
botmux plugin service start dingtalk
botmux plugin service status
botmux plugin service stop dingtalk
```

单个连接的只读状态与日志：

```bash
botmux dingtalk-plugin status --json
botmux dingtalk-plugin logs --config /absolute/registered/config.json --lines 100
botmux dingtalk-plugin logs --config /absolute/registered/config.json --core --lines 100
```

区分以下状态：

- `started`：进程已创建，不代表 Stream 认证或连接完成。
- `connected`：运行记录、进程身份和 Stream 状态相互匹配。
- `unknown`：权限、PID 命名空间、损坏记录或证据不足导致无法核验；不等于离线。
- `stopped`：受控停止已完成；仍应结合 service 状态检查是否有其它实例。

停止过程先停止新调度，排空已接纳 callback 和在途 tick，再停止专用 Core。配置、凭据或持久状态的永久错误会停泊该连接；修复后由管理员显式启动，不连续自动重试。

## 日志与回复

网关与专用 Core 分离记录 stdout/stderr。日志读取必须有界，并拒绝软链、非普通文件和越出私有根的路径。日志可能包含任务内容，对外分享前仍需脱敏。

有效 session webhook 上的被动短回复不需要主动发送权限。webhook 缺失、临近过期或被明确拒绝时，实现可按协议进入主动发送；主动接口 403 应检查应用权限。请求结果未知时不自动重发，也不把 HTTP 200 本身当作业务成功。

## 迁移检查表

- 旧网关和旧 supervisor 已停止，不会发生双连接分流。
- 私有数据根已备份，路径、属主和权限保持有效。
- 新插件与旧环境使用同一个 HOME/数据根；没有把连接目录复制到世界可读位置。
- 配置中的专用端口未被其它连接或进程占用。
- 先核对清单，再启动 service；逐连接检查 Core PID、birth/boot 与 Stream 状态。
- 真实租户验收完成前，不把离线 fake 结果表述为生产验证。

## 离线验收边界

`npm run test:integration` 使用真实 Core CLI 和独立 Core 子进程，但 DingTalk 与模型 CLI 均为 fake。该测试验证装载、鉴权、生命周期和 trigger/result 链路，不验证真实应用权限、平台重投、网络质量或租户配置。上线前仍需在目标环境进行人工验收。

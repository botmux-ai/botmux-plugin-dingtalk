# DingTalk 网关核心与集成契约

## 进程与依赖边界

独立插件包含三层入口：

- `dist/service/index.js`：宿主 service 组合与公开网关能力。
- `src/service/runner.ts` 对应的 `dist/service/runner.js`：单个连接的前台运行进程。
- `dist/cli/index.js` 与 `dist/dashboard/index.js`：Core 的 CLI 和 Dashboard 适配入口。

Dashboard 摘要 opt-in 由 `package.json` 与 `plugin.json` 的 `dashboard.summary: 1` 声明；`dist/dashboard/summary.json` 使用 `schemaVersion: 1`，service 必须提供固定 port，runner 的摘要 endpoint 固定为 `/botmux/dashboard-summary`。

运行时代理只通过公开包 `@botmux-ai/native-gateway-sdk` 使用协议、认证 loopback client 和 managed-core 生命周期。插件不得 import 主仓 `src/`、`dist/` 或私有工具模块；构建也不得把这些文件打包进产物。

一个连接持有一把实例锁，并拥有自己的状态文件、Core 生成记录和专用 Core。runner 只有在专用 Core 的签名 sourceIdentity、PID、bot ID、boot、协议版本与能力均验证通过后，才启动 Stream。

## trigger/result

入站消息先冻结身份、路由、回复目标、幂等键和请求，再持久化并 ACK。独立 tick 执行远端副作用：

1. 使用认证 loopback client 向专用 Core 发起新会话或续聊 trigger。
2. 保存精确的 session/trigger 身份，并按协议读取 result。
3. 将最终文本切分并通过 fake 可替换、生产真实 DingTalk 出站边界回复。
4. 只有明确结果才推进状态；网络中断、超时、5xx 或不可解析成功响应保留不确定状态。

Core client 的 HMAC 凭据仅存在于本次启动内存中。每个响应还需携带与请求挑战、方法、路径、端口和响应字节绑定的 Core proof。业务调用复用经过证明的连接；重连后必须重新 prove，不能自动重放业务请求。

## 仅限 fenced-run 的 gateway factory 接缝

生产 runner 默认调用真实 `createDingtalkGateway`，使用真实 Stream/HTTP transport。只有同时满足以下条件才允许加载测试 factory：

- `BOTMUX_FENCED_RUN=1`；
- `BOTMUX_DINGTALK_GATEWAY_FACTORY` 指向显式测试模块；
- 非 fenced 环境下出现 factory 变量必须拒绝，而不是忽略后继续意外注入。

约定 runner 先加载并等待模块的 `createGateway` bootstrap，取得真实运行路径使用的工厂：

```ts
const createInjectedGateway = await factoryModule.createGateway({
  options: { configFile, env },   // 启动上下文，不是业务 gateway options
  createProductionGateway,        // runner 提供的真实组合函数
});
const gateway = createInjectedGateway(options);
```

第二阶段由 `createProductionGateway({ ...options, request, socketFactory })` 创建真实的 `{ bridge, stream, stop }`，只覆盖 DingTalk `request` 与 `socketFactory`。不能替换 Core client、sourceIdentity 验证、managed-core launcher、trigger/result 或状态存储。dual 探针另用 `BOTMUX_DINGTALK_FAKE_CORE_DIAGNOSTICS=1` 对真实 Core 方法加被动观察：只记录方法名和固定错误码/状态，原样返回结果或重抛原错误，不重试、不改变业务响应。

本仓 fake factory 位于 `test/integration/fixtures/fake-gateway-factory.mjs`。它从 `BOTMUX_DINGTALK_FAKE_CONTROL_DIR` 读取文件队列，所有平台 URL 都在 fake 内终结；没有回退到全局 `fetch` 或真实 WebSocket 的路径。

## fake agent

`test/integration/fixtures/fake-agent-cli.mjs` 实现 Core 使用的最小 app-server JSON-RPC 流程：`initialize`、`thread/start`、`turn/start`、最终 `item/completed` 和 `turn/completed`，以及清理所需方法。它记录真实 Core 发来的请求并返回固定答案，不启动网络服务，不冒充 Core HTTP API。

## 一键集成测试

```bash
BOTMUX_CORE_CHECKOUT=/absolute/path/to/core \
BOTMUX_CORE_CLI=/absolute/path/to/core/dist/cli.js \
bun run test:integration
```

外层脚本构建并校验插件，然后通过 `$BOTMUX_CORE_CHECKOUT/scripts/fenced-run.ts` 启动内层。内层在同一个临时 HOME 中：

1. 执行真实 `plugin install --link` 与 `plugin enable`。
2. 以私有文件格式创建仅含假身份和 secret 引用的连接及 `stopped` 意图，再执行真实插件 CLI 的 help/status。
3. 启动宿主 Core/Dashboard 和 `dingtalk` host service，通过真实 CLI/controller 执行连接 start。
4. 拉取 Dashboard 摘要并核对连接；执行 restart，确认 gateway/Core 代次与 PID 均更换，再核对在线摘要。
5. 经 fake Stream 发布文字消息，等待真实专用 Core 调用 fake agent、真实 result 轮询与 fake DingTalk 回复。
6. 通过真实 CLI/controller 执行连接 stop，再停止 service 和临时 Core，检查退出与清理。

测试输出应明确列出各阶段和最终通过标记。缺少入口、factory 接缝、签名证明或任何真实子进程行为时应失败，不能降级为纯 mock Core 测试。

随后 `test/integration/dual-connection.mjs` 在同一 fenced-run 的独立临时 HOME 中启动两条连接，验证：

- 两个 gateway 和两个 dedicated Core 的 PID 全部分离，实际 Core 环境中的 100 端口 proxy range 不重叠；该探针目前要求 Linux `/proc`。
- 只 restart/stop A 时，B 的 Core、Stream 和 controller 保持可用；A 停止后 B 能继续同一会话的新 trigger。
- 两条消息的 session/trigger、agent 进程和 fake webhook 回复互不串线。
- `controller.json` 在 service 存活期间指向固定 endpoint、真实 PID/processStart、每次启动随机 generation 和私有 `tokenFile`；同 root 的 controller 生命周期锁拒绝第二个实例，旧 close 只能按相同 generation 删除自己的描述。连接 restart/stop 不改变它；整个 service stop 后描述删除，而宿主 token 文件按约定保留且权限/内容不变。

默认通过 `--link` 做开发联调。发布验收使用 `bun run test:integration:tarball`：构建把公开 SDK、ws、zod 及其许可证纳入 `dist/`，React 由宿主通过 `api.react` 提供；不保留生产 npm 依赖。ws 的可选原生加速模块由本地 shim 固定为纯 JS fallback，避免解析验证包之外的代码。测试以 `plugin install-verified file:<真实tgz> --guard-json <guard>` 在隔离 HOME 中离线安装，覆盖 SRI 篡改拒绝、preinstall 抑制、安装后入口加载及完整单连接收发；同一 tarball 随后在非 link 双连接场景中验证进程、消息和停止隔离。仓库根 `npm pack` 的文件清单还必须与受测包一致，压缩包超过 1 MiB 会失败。

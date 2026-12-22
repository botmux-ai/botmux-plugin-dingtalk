# Botmux DingTalk 插件

`@botmux-ai/plugin-dingtalk` 是独立的 Botmux 原生 IM 网关插件。一个插件 service 可以管理多个 DingTalk 企业内部应用连接；每个连接都有独立网关、独立专用 Core 进程和独立状态目录。插件只依赖公开的 `@botmux-ai/native-gateway-sdk`，不导入或打包 Botmux 主仓源码。

当前范围：文字单聊、群内真实 `@机器人`、管理员挑战配对、允许名单、启停/状态/日志，以及宿主管理员 Dashboard 摘要。离线测试使用假传输和假 agent，不代表真实租户权限或收发已经验收。

## 要求

- Node.js 22 或更高版本。
- 支持 native gateway protocol 1 的 Botmux Core。
- 已安装并可非交互运行的 AI CLI，以及一个可写项目目录。
- DingTalk 企业内部应用已启用机器人与 Stream 接收模式；如需在 session webhook 失效后主动回复，还需相应的单聊/群聊发送权限。

## 安装与启用

从源码做本地安装：

```bash
bun install --frozen-lockfile
bun run build
bun run validate
botmux plugin install /absolute/path/to/botmux-plugin-dingtalk --link
botmux plugin enable dingtalk
botmux plugin service start dingtalk
```

`--link` 适合本地开发，Core 会读取当前 checkout 的 `dist/`；修改源码后需重新构建并重启该插件 service。发布物将公开 SDK、ws 和 zod 打包进 `dist/`，Dashboard 复用宿主 `api.react`，不携带第二份 React；不声明生产 npm 依赖。ws 可选原生加速模块固定使用可移植的纯 JS fallback。第三方许可证逐字保存在 `dist/licenses/`，因此非 link 安装只复制 `dist/` 也能运行，tarball 的 SHA-512 覆盖插件自身的完整运行闭包；Node 内建与宿主 React 属于 Core 信任边界。

自包含 tarball 必须写为 `file:/absolute/path/package.tgz` 以进入 npm 包安装路径。正式确认安装使用 Core 生成的 guard 执行 `botmux plugin install-verified ... --guard-json ...`，不要绕过 SRI 或手工伪造确认。构建和测试不会自动发布包。

源码开发需要能解析公开 SDK；SDK 尚未发布时，可在本机显式提供兼容 checkout：`npm install --ignore-scripts --no-save /absolute/path/to/core/packages/native-gateway-sdk`。该本地包只参与开发构建，不会成为 tarball 的运行时依赖。

## 首次配置与 secret

在宿主交互终端运行：

```bash
botmux dingtalk-plugin setup
```

向导需要 Client ID、Client Secret、企业/机器人标识、CLI、工作目录和专用 Core 端口。Client Secret 使用隐藏输入，不支持把明文 secret 作为命令行参数。等待 Stream 连接后，用预期管理员账号**单聊**机器人发送完整随机挑战码；群聊、媒体消息和过期挑战不能授予管理员身份。

默认私有目录：

```text
~/.botmux/dingtalk/
└── connections/<clientId 的 SHA-256>/
    ├── config.json
    ├── secrets/
    ├── state.json
    └── core-data/
```

配置与 secret 文件为 `0600`，私有目录为 `0700`。`config.json` 只保存 `secretFile` **或** `secretEnv` 引用，不保存明文 Client Secret：

- `secretFile`：当前用户拥有的非软链普通文件，权限 `0600`，单行且不超过 8192 字节。
- `secretEnv`：以 `DINGTALK_` 开头的环境变量名。变量只应注入插件 service 环境，不应写进公开配置或日志。

身份绑定、CLI、后端、模型、工作目录、状态目录和端口变化需要重启连接。名称、允许名单等热字段按实现支持读取新值；保存冲突时应重新读取配置，不要盲目重试未知结果。

## 单个 service，多个连接

对每个应用分别执行配对。所有已登记连接由同一个 host service 管理：

```bash
botmux plugin service status
botmux plugin service restart dingtalk
botmux plugin service stop dingtalk
botmux plugin service start dingtalk
```

每个连接使用自己的 Client ID、实例锁、状态文件、专用 Core 端口和生成记录。一个 Client ID 在同一数据根只能有一个运行中的网关。Stream 会在同应用的多个连接间分流，本机锁不提供跨主机或跨 HOME 的单活保证。

## CLI

```bash
botmux dingtalk-plugin --help
botmux dingtalk-plugin status --json
botmux dingtalk-plugin start --config /absolute/registered/config.json
botmux dingtalk-plugin restart --config /absolute/registered/config.json
botmux dingtalk-plugin stop --config /absolute/registered/config.json
botmux dingtalk-plugin logs --config /absolute/registered/config.json --lines 100
botmux dingtalk-plugin logs --config /absolute/registered/config.json --core --lines 100
botmux dingtalk-plugin identify --config /absolute/registered/config.json --output /absolute/new-identity.json
```

`identify` 只生成新的私有身份验证文件，不自动修改允许名单。参数错误退出 2，操作失败退出 1；永久配置/状态错误使用专用非零退出码，避免 supervisor 无意义地连续重启。更多命令与状态语义见 [CLI 说明](docs/dingtalk-cli.md)。

## Dashboard

沿用 Core Dashboard 登录与宿主管理员鉴权。摘要只暴露连接数量、运行/连接状态与有界诊断信息；不会向浏览器返回 Client Secret、secret 文件内容或环境变量值。普通只读访客、非宿主管理员和沙盒上下文不能被当作宿主控制权限。

Dashboard 的“已接纳”不等于 Stream 已连接；PID 存在也不等于进程身份匹配。状态不可核验时显示未知，不应据此猜测离线或强杀进程。

## 原位迁移

从包含旧 DingTalk 接入的 Core checkout 迁移时，可以复用原有 `~/.botmux/dingtalk` 数据根，不需要重建应用或复制 secret：

1. 在旧环境停止全部旧 DingTalk 网关，并确认没有旧 supervisor 会继续拉起它们。
2. 备份私有数据根；不要改变现有目录和文件的私有权限，也不要把备份放到公开目录。
3. 安装并启用本插件，保持相同的 `HOME`、`BOTMUX_DINGTALK_ROOT`（如显式设置）和配置路径。
4. 先运行 `botmux dingtalk-plugin status --json` 核对连接清单，再启动 `dingtalk` 插件 service。
5. 逐个验证 Stream 状态、专用 Core 身份和测试消息；确认前不要同时运行旧、新两套网关。

原位迁移不会把 DingTalk 身份转换成其他 IM 身份，也不会改写其他平台的 `bots.json` 或 `.env`。配置版本不兼容时应停止并恢复备份，不要删除旧状态来强行启动。

## 限制与安全边界

- 当前仅处理文字；媒体附件、流式卡片、交互按钮、其他 IM 的话题线程及机器人互 `@` 不在当前范围。
- 群聊按人隔离不是群内隐私或操作系统沙箱；回复仍对群成员可见。
- CALLBACK 是 fire-and-forget；本地先持久化再 ACK，但不承诺平台重投或端到端 exactly-once。
- 发送结果未知时保留不确定状态，不自动换通道重发。撤权、停止和配置写入也不会把未知远端结果伪装成成功。
- 回复中的本机地址默认隐藏；关闭该保护前，应确认所有收件人都可看到这些地址。
- 真实租户上线前仍需单独验证应用发布、权限、挑战配对、私聊/群 `@`、断线恢复、主动发送与启停。

协议与测试接缝见 [核心说明](docs/dingtalk-core.md)，使用细节见 [接入说明](docs/dingtalk.md)。

## 构建与测试

构建与测试使用 [Bun 1.5](https://bun.sh/)（`packageManager` 钉 `bun@1.5.0`）；打包测试仍会用 Node 22+ 验证产物的双运行时兼容与 runner 进程启动。

```bash
bun run typecheck
bun run build
bun run validate
bun run test:unit
bun run test:browser   # 需本机 Chromium；缺失时跳过（BOTMUX_REQUIRE_BROWSER=1 可强制）
# 或完整链：bun run test
```

锁文件 `bun.lock` 仅引用公网 `https://registry.npmjs.org/`，可用全新空缓存 `bun install --frozen-lockfile --no-cache` 复现。

完整 bun:test 套件包含 41 个测试文件、471 个用例；未设置 `BOTMUX_CORE_CHECKOUT` 时为 **470 passed、1 skipped**（唯一跳过项是真实 Core 仿真 `test/dingtalk-sim.integration.test.ts`）。要运行该真实 Core 仿真，先在 Core checkout 中完成构建，再导出 `BOTMUX_CORE_CHECKOUT`：

```bash
export BOTMUX_CORE_CHECKOUT=/absolute/path/to/prebuilt/core
bun run test:unit
```

构建生成：

```text
dist/service/index.js
dist/service/runner.js
dist/cli/index.js
dist/cli/commands.json
dist/dashboard/index.js
dist/dashboard/summary.json
dist/LICENSE
dist/licenses/
dist/types/
```

`@botmux-ai/native-gateway-sdk`、ws、zod 作为开发期依赖打包进 Node 入口；Dashboard 使用宿主 `api.react`，Node 内建模块保持 external。`dist/licenses/` 保存所有实际打包包的许可证。`validate` 检查 manifest、无生产依赖、许可清单、可选原生模块隔离、4 MiB dist 体积预算、绝对 checkout 路径和公开文本中的敏感来源信息。

### 真实 Core 离线集成

准备一个已构建、支持本协议的 Core checkout；测试只读它的 `dist/cli.js` 和 `scripts/fenced-run.ts`：

```bash
BOTMUX_CORE_CHECKOUT=/absolute/path/to/core \
BOTMUX_CORE_CLI=/absolute/path/to/core/dist/cli.js \
bun run test:integration
```

若 `BOTMUX_CORE_CLI` 省略，默认使用 `$BOTMUX_CORE_CHECKOUT/dist/cli.js`。脚本先构建并校验插件，再进入一次 fenced-run，在同一个临时 HOME 中执行真实的插件安装、启用、service 启停、连接 start/restart/stop、Dashboard 摘要请求和 CLI 调用。DingTalk Stream/HTTP 与 agent CLI 是本地 fake；专用 Core、sourceIdentity 的签名证明、trigger/result 和状态持久化使用真实实现。

真实非 link tarball 验收使用：

```bash
BOTMUX_CORE_CHECKOUT=/absolute/path/to/core \
BOTMUX_CORE_CLI=/absolute/path/to/core/dist/cli.js \
bun run test:integration:tarball
```

该模式用 `npm pack --ignore-scripts` 生成真实 tarball，在隔离 HOME 中计算最终字节的 SHA-512，经 `plugin install-verified file:<tgz> --guard-json <guard>` 离线安装。它验证单字节篡改拒绝、故意注入的 preinstall 不产生副作用、安装目录无 `node_modules`、四个入口从安装后的 `dist/` 加载，并继续执行同一套真实收发与生命周期流程。

集成后半段使用独立临时 HOME 启动两条连接，核对 gateway/dedicated Core 进程分离、100 端口 proxy range 不重叠、消息隔离、A 停止后 B 续聊，以及 controller 描述文件/tokenFile 生命周期。实际 Core range 探针目前依赖 Linux `/proc`，其它平台会明确失败而不是静默跳过。测试不需要真实 DingTalk 凭据，不访问真实 DingTalk，也不接触宿主 daemon。

`bun run test:browser` 使用真实 Chromium 加载安装产物中的 Dashboard URL，由测试宿主提供 `api.react` 和 renderer，实际渲染配置并读取日志；没有 Chromium 时默认跳过（设置 `BOTMUX_REQUIRE_BROWSER=1` 则明确失败）。`bun run test:release` 串起类型检查、构建、校验、单测、真实浏览器和 tarball 集成，作为发布前完整门禁。

# DingTalk CLI 说明

插件启用后，Core 以一级命令暴露 `botmux dingtalk-plugin`。使用 `botmux dingtalk-plugin --help` 查看当前构建支持的精确参数。

## setup

```bash
botmux dingtalk-plugin setup
```

交互式创建独立连接配置。Client Secret 只从隐藏输入读取；主动取消不提交配置。挑战码必须由预期管理员账号通过机器人单聊发送，不能通过群聊认领。

## status

```bash
botmux dingtalk-plugin status --json
```

列出当前数据根登记的连接、运行意图和可核验状态。JSON 只写 stdout；诊断可写 stderr。沙盒或宿主进程不可见时返回未知，不把不可观测猜测为离线。

## logs

```bash
botmux dingtalk-plugin logs --config /absolute/registered/config.json --lines 100
botmux dingtalk-plugin logs --config /absolute/registered/config.json --core --lines 100
```

默认读取该连接的网关日志，`--core` 读取专用 Core 日志。行数有上限；缺失日志与不可安全读取是不同的诊断。配置文件损坏不应导致读取任意路径。

## identify

```bash
botmux dingtalk-plugin identify --config /absolute/registered/config.json --output /absolute/new-identity.json
```

停止正式网关后，可用另一个账号完成挑战验证。输出文件以独占创建、`0600` 权限保存，不覆盖已有文件，不自动修改允许名单。管理员在本机核对结果后再显式授权。

也可使用 `--client-id` 与 `--secret-file`/`--secret-env` 验证尚未登记的连接，具体以当前 `--help` 为准。secret 本身不是命令行参数。

## 聊天命令

- `/help`：显示该连接支持的命令。
- `/status`：显示当前路由是否有未完成任务或未知管理结果。
- `/stop`：停止精确的在途任务；结果未知时不通过重放 trigger 来查找任务。
- `/restart`：显式隔离旧状态并开始新会话，不代表未知远端操作已被停止。
- `/grant <staffId>`、`/revoke <staffId>`：仅配置管理员可用；撤销先解除旧路由，再处理在途任务。
- `/repo [相对目录]`：在允许工作根内查看或切换目录；真实路径不得逃逸允许根，共享群会话受管理员限制。

未知斜杠命令和普通文本交给 CLI。群聊命令只有在平台事件真实 `@机器人` 时才处理。

## 生命周期与退出码

整个 service 使用 `botmux plugin service start|stop|restart dingtalk`，以及 `botmux plugin service status`。普通参数错误退出 2，操作失败退出 1，永久配置/状态失败使用独立非零退出码。不要把“命令已接纳”“进程已启动”“Stream 已连接”混为一谈。

CLI 对 controller 请求应用 `dingtalkLifecycleObservationBudget` 的 start/stop/restart 分级观察期限，并真正 abort 超时请求。超时只报告 `unconfirmed`，不据此断言 controller 离线，也不自动重放生命周期操作；持久化的运行意图仍需通过 status 和宿主日志核查。

# 在 Antigravity 中将任务委派给 DeepSeek Harness

## Why

用户希望在 Antigravity 中讨论和验收改动，同时让 DeepSeek Harness（DSH）沿用已有项目与会话完成编码和自测。[前期调研](../../../docs/research/antigravity-dsh-implementation.md)已验证核心执行和历史读写机制，可以据此将 [antigravity-codex](https://github.com/agy-codex/antigravity-codex) 的协作流程扩展到 DSH。

## What Changes

- 新增独立插件 `dsh-collaborator`。用户在当前对话输入 `/dsh` 后选定项目、会话、执行方式、模型和推理强度。后续消息沿用配置，重复输入可重选，退出只解除本对话的绑定。
- 在桌面端提供右侧控制台，终端提供同一套操作的文字入口。用户可以查看执行进度、工具结果、文件差异、用量，随时停止任务。
- 由 Antigravity 澄清需求并终审。小任务直接委派，复杂变更等待用户确认方案。DSH 负责实施与自测，失败时可在原会话返修。
- 支持新建、原位续聊、分叉、改名、只读审查、图片输入、隔离工作树和结构化交付。允许只导入历史并全程仅用 Antigravity。
- 支持写权冲突处理、可取消的等待、持有者协作投递和异常恢复。分别显示可用的速度档位、账户余额及报告约束，明确标注与参考行为的差异。
- 提供 macOS、Linux、Windows 安装、体检、升级、回滚、卸载及可选的双端共享状态。

## Capabilities

### New Capabilities

- `delegation-workflow` 规定显式触发、对话绑定、方案确认、终审和返修。
- `dsh-execution` 规定执行路由、受限启动、图片、审批、事件归属和运行完成条件。
- `session-handoff` 规定项目与会话发现、历史读取、原位恢复、分叉、改名及离线接管。
- `run-control` 规定并发写入、幂等投递、写权冲突、停止及异常恢复。
- `workspace-review` 规定只读审查、Git 证据、工作树清理和交付报告。
- `collaboration-console` 规定面板与终端交互、状态隔离、历史渲染、用量和完成通知。
- `plugin-lifecycle` 规定跨平台安装、兼容性检测、共享初始化及安全卸载。

### Modified Capabilities

无。仓库尚未发布功能规范。

## Impact

- 新增插件目录、共享的 TypeScript 运行核心、平台启动脚本、任务模板、发行包和验证工具。插件可与参考插件并存，无需部署常驻 MCP 服务。
- 执行依赖兼容的 Node.js、DSH CLI 与官方 SDK。Git 用于变更核验和工作树隔离。DSH Desktop 协作扩展单独启用，普通安装不修改其他客户端。
- 用户主动委派后才向选定的模型服务商发送任务内容。绑定和读取历史不触发推理。运行状态存放在用户私有目录，项目共享文件只在用户明确要求时创建。

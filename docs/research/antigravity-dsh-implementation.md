# Antigravity 委派给 DeepSeek Harness 的技术方案

**建议保留参考插件的操作流程和右侧控制台，用 DSH 官方 TypeScript SDK 的 `sdk-preset` 执行任务，用独立的本地读取器导入历史。** 在隔离环境中，已用发布版 DSH 跑通真实文件写入、只读拒写、跨进程续聊、停止后恢复、分叉、改名与离线历史读取。模型响应由本地服务模拟。尚未进行 Antigravity App 和 DSH Desktop 双端联调。

调研日期为 2026-12-15。下文用 AGY 指 Antigravity 宿主，用 DSH 指 DeepSeek Harness。目标仓库为 [zaleGZL/antigravity-dsh](https://github.com/zaleGZL/antigravity-dsh)。本文是实施建议，未安装插件，未改动用户的 DSH 配置。产品命令统一用 `/dsh`，与[发布包的可执行名][dbin]一致。

| 首先要决定的事 | 建议 | 验收边界 |
| --- | --- | --- |
| 怎样保留使用习惯 | 沿用“选项目或会话 → 应用配置 → 聊需求 → 委派 → AGY 终审”，重用原插件前端和用例 | 首次显式激活，同一 AGY 对话持续生效。退出、重绑、停止互相独立 |
| 怎样保留 DSH 历史 | 绑定时只读，执行时才恢复原会话。分叉和改名通过原生服务完成 | 新旧会话能在 DSH 复查。不能用重新发送摘要冒充原位续聊 |
| 怎样理解“功能一致” | 对照参考版本逐项验收。区分直接支持、插件补足和仍有差异的能力 | 优先级加速、向占用中的 Desktop 直接投递、服务商配额、生成期 schema 约束均有差异。对应方案见下文，不把降级算成完全等价 |
| 先做什么 | 先打通“AGY 终端 → SDK → Git 证据 → 原会话返修”，同时尽早验证 App 的面板和回传 | 两项验证都通过后投入完整控制台移植 |

**阅读顺序**　[技术选型](#技术选型) · [实测记录](#实测记录) · [功能对齐](#功能对齐) · [模块和协议](#模块和协议) · [执行与验收](#执行与验收) · [历史与接管](#历史与接管) · [并发与恢复](#并发与恢复) · [交付计划](#交付计划) · [参考实现细节](#参考实现细节)

## 技术选型

研究基线固定在参考仓库 [main 的 1c627a1][refsha]，其[插件清单][rmanifest]仍为 1.4.0。该提交包含发布标签之后的[信号处理、失效任务清理与强制退出修复][rlifecycle]。DSH 采用 2026-12-15 查询到的 [npm 分发包 0.3.0-rc.2][npmcli] 和 [dsh-v0.3.0-rc.2 的 3c8592f][dtag]。当日 [master 的 5cbf6b8][dmaster] 与该标签[有差异][dcompare]。以下链接按发布标签的提交固定，避免把开发分支能力当成已发布接口。

| 候选入口 | 核实到的能力和约束 | 选择 |
| --- | --- | --- |
| `dsh headless --json -` | 从 stdin 收单次任务，首事件给出会话 ID，可用 `--session-id` 精确续聊。按步骤提交 NDJSON。默认不使用 GUI 托管凭据，缺少实时审批回答通道。[认证和续聊][dh1]、[事件与退出条件][dh2] | 适合独立诊断和最小复现。不能作为 SDK 失败后的自动重试，避免切换身份或重复执行 |
| `dsh acp` | 有 `session/list`、`resume`、`cancel`、模型与推理选项、图片和审批。该实现未提供历史回放、fork、附加目录和模式切换。[ACP 能力表][dacp] | 可作为未来的通用协议适配器。首版不维护第二套执行通道 |
| `@deepseek-ai/dsh-sdk-client` + `sdk-preset` | 通过 stdio JSON-RPC 启动本地子进程。沿用 Web 端内置的 Agent 预设，支持指定模型、原位恢复、图片、审批、用户问题、事件订阅及等待后代。[SDK 客户端][dclient]、[预设组合][dpreset]、[请求定义][dproto] | **主执行通道**。每个运行独占一个进程，模型与目录在初始化时确定。停止一个任务不影响另一会话 |
| DSH 本地服务 | SDK 请求表没有列出历史枚举、改名、fork 和向其他进程投递的专用方法。DSH 的会话查询、持久化、标题及工作区服务覆盖其中多项。[协议方法表][dmethods]、[查询服务][dquery]、[官方分叉实现][dfork] | **补足管理能力**。只读历史用最小 Cordis 组合，必须取得写权的操作用限定版本的 DSH 扩展。自定义接口留在插件内部 |

宿主按两个入口设计。[Google 的插件构建文档][gplugins]和[技能文档][gskills]支持用清单与 `SKILL.md` 注册命令。[Sidecars 文档][gsidecar]把该能力列在 Antigravity App 下，说明了显式启用、生命周期及 `agentapi send-message`。参考实现还依赖 [`has_web_ui` 和 AUX_PANE][rsidecar]、[`sidecar_sdk`][rapi]、[`window.sidecar`][rwindow]。这些字段按实机能力探测，静态校验通过不能证明宿主会渲染面板。

- **App** 提供 `sidecar://dsh-collaborator/dsh-console/` 入口。应用配置后原会话收到确认，面板常驻显示进度。无法自动展开时保留可点击入口。
- **agy CLI 或面板不可用时**，`/dsh` 在对话内列出编号选项和当前配置，调用同一个绑定接口。保留任务、续聊、历史、停止和 Diff 的文字路径。没有宿主会话 ID 时只允许显式的一次性运行，禁止猜测最近的对话。

## 实测记录

在 macOS arm64 的临时目录执行。宿主为 `agy 1.5.30`，DSH 用经 [Node 官方校验文件][nodehash]核对的 Node 26.15.0，CLI 和客户端同为 `0.3.0-rc.2`。本机默认 Node 22.23.2 不满足[此版 DSH 的 engines][dengine]。没有使用全局 DSH、真实密钥、既有会话或外部模型。以下为本次观察，非上游的兼容性保证。

| 验证 | 操作与观察 | 对实现的约束 |
| --- | --- | --- |
| 宿主发现 | 在参考仓库执行 `agy plugin validate ./plugin --strict --json`，发现 1 个 skill、1 个 rule、1 个 hook、1 个 sidecar，`findings=[]` | 仅验证参考插件的结构。新插件必须重复验证并在 App 测试 |
| 新建与精确恢复 | 第一个 SDK 进程收到 `messageId`、对应的 `agent/inbox/spliced` 和 `turn/end`。关闭进程后用相同 home、ID 和目录恢复，恢复本身没有模型调用。第二轮模型请求含首轮回复 | 会话身份用原生 ID。SDK 握手回报 `serverInfo.version=0.0.1`，CLI 报 `0.3.0-rc.2`，两者不能混用 |
| 写权与错误 | 保持第一进程打开，另一进程恢复同一 ID，报 `already owned by an active write handle`。释放后可恢复。不存在的 ID 被拒绝 | 即使轮次结束，持有者仍可能占锁。独占期结束必须关闭进程，恢复失败不得隐式新建 |
| 原生管理 | 经临时 patch 访问 `sessionQuery`、`llm` 和 `workspaceRegistry`。在已完成轮次处分叉并 flush，恢复子会话后在 [agent/created][dagentcreated] 通过 `sessionTitle.rename` 改名。第三次读取时父子 ID、标题相互独立，均保留两轮回答 | 证明底层服务可组合。仍须验证 DSH Desktop 的刷新、项目归属和标题冲突 |
| 离线接管 | 单独用 5 个本地服务读取两个 `session.v4.jsonl.zstd` 会话。未启动 DSH CLI，前后 12 个源文件清单及 SHA-256 一致。6 个 `user/message` 中只有 2 个是用户输入 | 必须按 `data.source.kind` 过滤，避免把运行环境、技能目录和时间上下文当成人的指令 |
| 写入与审查 | 同一个模拟 `write` 工具调用在 `workspace-write` 下成功创建标记文件，在 `read-only` 下返回 `FS_SANDBOX_DENIED`，文件未出现。两次最后均为 `completed` | 必须分开判断模型轮次、工具结果和任务验收。此处只测了文件工具，未证明 shell 或第三方工具隔离 |
| 停止与再入 | 模型端收到请求后故意不返回响应，调用 `client.close()`，随后新进程能再次恢复该 ID | 验证了此场景下写权释放。不能从中推断所有外部子进程和远端请求已撤销 |

**复现方法**　按[上游 SDK 本地模型测试][dfixture]、[SSE 响应示例][rnode]和[会话查询测试][dquerytest]准备独立临时目录。用同版本的 [CLI][npmcli] 与 [SDK][npmsdk]，`HOME`、`DSH_HOME`、`DSH_AGENTS_HOME`、工作区都指向空目录，环境只传必需字段。将 `DEEPSEEK_BASE_URL` 指向本机随机回环端口，提供占位 key 和合成的 Messages SSE，应答依次返回唯一文本、工具调用、最终文本或故意挂起。启动 patch 禁用 `schedule`、`mcp-manager`、`hmr` 和请求日志。每项断言以服务端收到的消息、SDK 事件、实际文件及重启后的读回为准。实验脚本在临时目录执行，本文未把它们当作仓库的自动化测试。

## 功能对齐

以下是目标版本的验收清单。**已验证**指本地实验覆盖了核心机制，**可实现**指有明确的一手接口或插件内实现路径，**待联调**和**有差异**必须保留在发布清单，不能用界面占位通过验收。

| 参考能力与证据 | DSH 版本的验收要求 | 当前判断 |
| --- | --- | --- |
| [唤醒与记忆](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/rules/AGENTS.md#L1-L13) | 仅显式 `/dsh` 或明确委派时启用。再次输入打开重配，普通后续消息沿用绑定。“退出 /dsh”只解绑当前对话。 | 可实现 |
| [选择器](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/README.md#L92-L104) | 当前目录、新建、DSH 项目、未分组历史、按时间倒序、搜索与分页。可选模型、推理强度、执行方式。无工作区时仍可按宿主对话配置。 | 待联调 |
| [应用配置](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L1675-L1739) | 先在本地原子绑定，再发消息给当前对话。已同步走短确认，消息回传失败可带绑定凭据重试，避免重复导入。 | 待联调 |
| [分工与门禁](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/README.md#L80-L96) | AGY 澄清和评审，DSH 编码自测。小改或查日志直达，大改先出方案并等 Proceed。发现问题回原会话修复，最多三轮。 | 可实现 |
| [四种操作](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L14-L41) | 新建、原位续聊、分叉、只读审查均保留。基于分支的对抗审查使用独立只读会话。 | 已验证底层机制 |
| [历史接力](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/README.md#L102-L104) | 对接 DSH 原生会话和压缩记录。可恢复的保留 ID，不可恢复的明确区分“只导入正文”和“只接手目录”。 | 已验证本地读写 |
| [仅用 Antigravity](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/SKILL.md#L34-L39) | 导入分层摘要。运行器阻断全部 DSH 推理入口，禁查在线余额，不启动运行时。 | 已验证离线读取 |
| [占用应对](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/README.md#L142-L146) | 持有者可协作时投递。否则等待释放、提示用户切换或确认退出持有客户端、或显式分叉。绝不因超时重复派发。 | 有差异 |
| [实时面板](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/README.md#L90-L110) | 时间线、工具、命令、文件、Git、耗时、用量、停止、刷新和详情。保留 Markdown、表格、离线 MathML、附件、路径、主题与缩放。 | 待联调 |
| [停止与退出](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L1813-L1981) | 停止保留绑定，退出解除绑定。运行中禁止退出。崩溃后回收本插件的失效状态。 | 已验证进程停止 |
| [同步改名](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L996-L1048) | 新会话先保存待用标题。既有会话向原生标题服务写入并回读。未获写权时明确标记本地别名。 | 已验证原生服务 |
| [变更检查](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L1983-L2138) | 工作区总览、单文件补丁、二进制提示、未跟踪预览、刷新与截断。额外区分任务开始前已有变更。 | 可实现 |
| [交付与遥测](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2812-L2927) | 摘要、日志、事件、耗时、Token、命令证据和 Git 输出。后台任务结束提示按对话、运行 ID 去重。 | 可实现 |
| [报告约束](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/resources/report.schema.json#L1-L43) | 保留内置六字段与外部 schema。插件做严格校验，明确标出生成后校验与引擎生成约束的差别。 | 有差异 |
| [双端共享](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/docs/SHARED_WORKSPACE.md#L31-L65) | 仅显式初始化。共享 AGENTS.md、精简状态、宿主 SessionStart，上下文只读优先，不覆盖用户文件。 | 可实现 |
| [安装与升级](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/install.sh#L4-L15) | 一句话安装指引、手动安装、预演、原子替换、升级、回滚、开发链接、体检、停用与卸载。 | 待联调 |
| [三平台](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.ps1#L1-L98) | Bash 与 PowerShell 7+ 保留一致的命令入口和退出语义。主要逻辑使用同一 Node 核心。 | 待三平台验证 |

### 四项不能直接等价的能力

1. **响应速度**。参考选择器有 `priority/default`。已核实的 [SDK 初始化字段][dinit]只有 provider、model、reasoningEffort、maxTokens 等，未提供通用 `service_tier`。默认显示“由服务商决定”，不把 Flash、Pro 或思考强度冒充速度。按模型的真实 [路由目录和推理选项][dmodels]联动。将来仅为提供明确接口的 provider 启用速度选择。旧参数 `--tier` 遇到无法满足的非默认值，执行前报 `UNSUPPORTED_TIER`。
2. **桌面投递**。[参考队列][rqueue]能向已打开线程投递。DSH 默认存在[跨进程独占写权][dlease]，SDK 的 `prompt` 只作用于当前运行时的 Agent。先交付可取消的等待、确认释放和分叉。真正的在线投递需要持有者配合，按[并发与恢复](#并发与恢复)的 Desktop 扩展验收。只有等待释放时，界面必须写“等待写权”。
3. **额度**。[参考接口][rquota]的订阅窗口不能套用到 DSH 的多个 provider。DeepSeek 官方 API key 路由可在用户启用后由受控后端按需请求 [GET /user/balance][balance]，展示币种、余额、可用状态和时间。禁止把 API key 转发到自定义网关或前端。账号登录、无授权、自定义提供方若无可靠接口，只显示可观测 Token。失败保留上次值与“已过期”，不把余额换算成剩余请求数。
4. **结构化报告**。[参考实现][rschema]能传生成约束，当前 [SDK 请求定义][dmethods]未暴露同等参数。提供“要求 JSON + 本地严格校验”，产出无效时返回失败，绝不把无效文本包装成合格 JSON。需要生成阶段强约束的调用方可声明强制要求，缺能力时拒绝启动。

## 模块和协议

### 代码边界

优先移植参考插件的 HTML、主题与渲染、安装事务、任务模板、用例及用户文案结构。重写执行器、模型目录、认证、会话读写、额度与锁处理。若复制或改编上游代码，随分发物保留[原 MIT 许可与版权声明][rlicense]，记录来源提交。使用独立名称、Logo、目录和状态文件，让两个插件可同时启用。

```text
plugin/
  plugin.json                       dsh-collaborator，命令 /dsh
  rules/AGENTS.md                   触发、续用、重选、退出
  hooks.json                        PreInvocation，按当前会话通知
  skills/dsh/SKILL.md               分级、任务书、确认、执行、终审
  skills/dsh/resources/             实现、修复、常规及对抗审查模板与报告 schema
  skills/dsh/scripts/run-dsh.{sh,ps1}
  sidecars/dsh-console/             sidecar.json、server.mjs、index.html
  runtime/                          构建产物，由 runner、Sidecar、Hook 共用
  install.sh  install.ps1
src/
  core/                             绑定、运行、锁、状态、事件归并、错误
  adapters/antigravity/             面板、消息回传、会话识别、终端回退
  adapters/dsh/                     SDK、离线历史、原生扩展、权限、能力探测
  git/  reports/  cli/              工作树、差异、报告验证、参数解析
tests/                              契约、隔离集成、三平台、宿主验收
```

```mermaid
sequenceDiagram
    actor U as 用户
    participant A as Antigravity
    participant P as 侧栏或终端选择器
    participant S as 本地状态与历史读取器
    participant R as 任务运行器
    participant D as DSH SDK 子进程
    U->>A: /dsh
    A->>P: 打开选择器
    P->>S: 选择项目、会话、方式，生成 binding_id
    S-->>A: 绑定回执与已过滤的近期历史
    alt 仅用 Antigravity
        A-->>U: AGY 接管，后续不调用 DSH
    else 委派
        U->>A: 提出任务，复杂变更确认方案
        A->>R: 携带绑定、任务书和验收条件
        R->>S: 校验权限，登记 run_id 和 Git 基线
        R->>D: 初始化，必要时恢复，再提交提示
        loop 执行与自测
            D-->>R: 会话、工具与状态事件
            R->>S: 追加脱敏记录
            P->>S: 读取当前对话状态
        end
        R->>D: 等待全部工作结束并关闭
        R-->>A: 原生 ID、结果、检查证据和 Diff
        A-->>U: 终审通过，或向同一会话提出返修
    end
```

**进程边界**。面板只负责展示和控制请求，不能执行任意命令。AGY 调用启动脚本定位受支持的 Node，并转发参数和退出码。每次普通委派独占一个运行器和一个 SDK 子进程。面板重启不应杀死任务。无需部署 MCP 服务、打开 DSH Web 端或代理模型流量。宿主内置 Node 和 DSH 运行用的 Node 分开检测，GUI 的 PATH 不可用时用安装时已校验的绝对路径。

### 命令与数据

下面的命令属于**拟实现的插件封装**。保留[参考脚本入口][rcli]，不把这些参数直接传给 `dsh`。

```bash
run-dsh.sh doctor
run-dsh.sh list-sessions --unassigned --limit 30 --offset 0
run-dsh.sh show-session "$SID" --turns 8 --sync-run-id "conv-$CID"
run-dsh.sh execute "$WORKSPACE" --conv-id "conv-$CID" --prompt "修复选中的测试并验证"
run-dsh.sh resume "$WORKSPACE" --conv-id "conv-$CID" --session "$SID" --prompt "补全空输入用例"
run-dsh.sh fork "$WORKSPACE" --conv-id "conv-$CID" --session "$SID" --prompt "尝试另一条实现路径"
run-dsh.sh review "$WORKSPACE" --conv-id "conv-$CID" --base main --adversarial
run-dsh.sh set-status --status exited --workspace "$WORKSPACE" --run-id "conv-$CID"
```

同时实现 `list-options`、`sync-options`、`list-projects`、`list-sessions <目录>|--all`、`init-shared [--exclude-state]`、`cleanup-worktree` 和 `set-status ready`。为无面板环境补 `status`、`stop`、`rename`、`diff`。PowerShell 保留 `-ConvId`、`-Session`、`-Image` 等映射，最终生成同一个请求。短提示与输入文件互斥，文件和图片在切换 cwd 前规范化，长文本用文件或 stdin，绝不拼进 shell 字符串。

**参数兼容规则**。以下参数由插件解释，无法满足时必须在发送任务前报错。

| 参考输入 | DSH 适配行为 |
| --- | --- |
| `--session`、`--last`、`.session_id` | 优先显式 ID，禁止与 `--last` 同用。显式 `--last` 只在当前绑定、home 和真实目录内定位最近可续会话。省略时先用绑定或固定指针，两者冲突则停止。这比参考 CLI 的全局最近会话范围更窄 |
| `--model`、`--effort`、`--tier` | 解析为经过能力检查的路由。优先本次明确指定，其次已确认绑定，再次为同一 DSH 实例的默认设置。速度档位按前述差异处理 |
| `--queue-on-lock`、`--no-queue-on-lock`、`--quit-app-on-lock` | 控制占用时的投递或等待。关闭客户端须同时具备本次的明确确认和所有者证据。无该能力的系统返回 `HINT_THREAD_LOCKED` 与可选动作 |
| `--structured`、`--schema`、`--output` | 两种 schema 选择互斥，沿用执行和审查范围。审查输出路径已存在时拒绝覆盖，内部日志另存。失败时不返回旧报告 |
| `--no-isolate`、`--verbose`、`--force` | 分别控制用户配置、详细日志和明确指定的恢复操作。均不能解除只读、会话归属或凭据保护 |

**退出和错误**。拟定插件退出码 0 为操作成功，1 为运行或验收失败，2 为输入或不支持的能力，4 为未解决的占用，5 为纯宿主模式硬拦截，130 为用户中止。底层信号和原始错误另存。结果中提供 `code`、`run_id`、`delivery`、`retryable` 和可选动作。只有能证明未投递的任务才允许自动重试。JSON-RPC 传输成功不代表任务成功。

内部类型采用以下设计。沿用参考 UI 的 `schema_version: 2` **输出视图**，新增字段可选。存储独立，不读取或覆盖参考插件状态。

```ts
type Binding = {
  conv_id: string
  binding_id: string
  revision: number
  workspace: string
  dsh_home_id: string
  workspace_id?: string
  session_id?: string
  mode: 'delegate' | 'antigravity-only'
  route?: { provider: string, model: string, reasoningEffort?: string }
}
type Run = {
  run_id: string
  conv_id: string
  binding_id: string
  request_id: string
  operation: 'execute' | 'resume' | 'fork' | 'review'
  session_id?: string
  message_id?: string
  state: 'queued' | 'starting' | 'running' | 'waiting_user' | 'stopping'
       | 'done' | 'error' | 'cancelled' | 'interrupted' | 'unknown'
  outcome?: 'completed' | 'partial' | 'blocked' | 'failed'
  last_seq: number
}
```

- **隔离键**。`conv_id=conv-<宿主 UUID>`，用于找本聊天的绑定。重选生成新的 `binding_id`，每次执行生成 `run_id`。原生会话键是 `(dsh_home_id, session_id)`，不由路径或标题推断。保留原始目录和当前有效目录，两者可能不同。读取 [工作目录投影][dprojection]，发现远程执行主机时禁止把远端路径当成本机路径写入。[宿主事件字段][ghooks]、[DSH 工作目录语义][dcwd]。
- **持久化**。建议使用用户私有目录 `~/.antigravity-dsh/`，以 SQLite 事务保存 bindings、runs、receipts 和 outbox，事件与大文件另存 `runs/<run_id>/`。唯一键 `(binding_id, request_id)` 防双击，更新带预期 revision 和绑定 ID，终态禁止回退。Hook 和旧 UI 只读原子导出的快照，不参与多方 JSON 读改写。凭证和消息正文不进入全局选项快照。
- **通信**。保留[接口清单](#侧栏接口)中 9 个业务路由和健康检查。读请求限制在已知目录与已选会话，写请求补绑定版本、请求 ID 与宿主会话证明。UI 通过宿主提供的 fetch，使用短时令牌关联本次面板。参数不是授权。生产环境缺少宿主 SDK 就关闭面板服务，独立调试仅绑定回环地址并校验随机令牌、来源与 Host。
- **切换防串话**。应用配置事务先成功，再通过 `window.sidecar.agent.sendMessage` 回传确认。用一次性回执关联表单、绑定与本轮对话，聊天中的“已同步”只作展示。回传不可用时使用有宿主支持的 `agentapi` 或可复制确认命令。失败仅重发回执，不能重复创建会话。空态未解析完工作区时不展示任何历史。

## 执行与验收

### 分级和授权

1. AGY 读取已选择目录的项目约定，核对请求范围。查日志、跑测试、明确的小修复走短提示。跨模块、重构、删除、涉及权限的变更先给出 `implementation_plan.md`，在 App 等待 Proceed，终端等价采用明确确认。[任务分级与审批][rgate]。批准只适用于当前计划版本、项目和权限范围。目标变化后需重新确认。
2. 任务书写明目标、允许修改的范围、禁改项、需要运行的检查和交付格式。先展示从历史接管的上下文范围，剔除密钥与无关对话。普通委派期间由 DSH 改业务文件，AGY 负责核对，需要修复时把证据发回原会话。仅用 AGY 时解除该分工。除非用户明确要求，任务书默认禁止提交、推送、强制重置和覆盖已有更改。[参考约束][rguard]。
3. 启动前校验绑定版本、路径、home、预设、路由和权限。按 `execute`、`resume`、`fork`、`review` 选择行为。审查用独立新会话，避免给开发会话永久写入审查权限。现有会话带工具权限和目录，明确限制再恢复。[恢复时的权限和路由变化][dresume]。
4. 只读审查解析并校验 `--base` 指向的 commit，比较 merge-base 到 HEAD。未指定分支时审查工作树，分别包含暂存、未暂存、未跟踪。对抗审查增加反证、边界、回归和可复现路径，常规审查按 Critical、Warning、Suggestion 分组，对抗审查按 P0 至 P3 分组，给出文件、行号、复现路径和修复建议。[参考审查模板][rreview]。不得趁审查修复代码。

### SDK 调用顺序

以下为协议伪代码。SDK 类和客户端方法来自[官方客户端][dsdkcode]，`policy`、`events`、`reports` 等对象是拟实现的插件模块。上游客户端通过 Node 启动 JS 入口，`dshBin` 指向 `lib/bin.js`，不能直接传 Windows 的 `.cmd` 包装器。[启动实现][dlaunch]

```ts
const client = new HarnessClient({
  profile: 'sdk-preset', dshHome: verifiedHome, processCwd: workspace,
  patches: [reviewedPatch], env: policy.childEnv, onUserQuestion
})
try {
  client.start()
  client.onRequest(approveOnceOrReject)
  await client.initialize({ cwd: workspace, ...route, approvalRequests: true })
  const sub = client.subscribeSessionTree(sid)
  try {
    if (isExisting) await client.resumeSession(sid, { permissionMode })
    await policy.verifyDirectoryAndPermissions(client, sid)
    const id = await client.prompt(sid, contentBlocks)
    await receipts.save(runId, sid, id)
    await events.consumeThroughWait(sub, id, client.request('session/wait', { sessionId: sid }))
    return reports.verify(runId)
  } finally {
    sub.close()
  }
} finally {
  await client.close()
}
```

- **创建**。运行器生成且先登记独立的 `session-<uuid>`，探测不存在后只给新任务使用。SDK 的 `prompt` 和工作目录查询均可能为未知 ID 建立会话，旧会话必须先显式 `resumeSession`。恢复失败立即中止。[目录方法][dclientcwd]、[SDK 会话创建][dcreate]。示例中的目录校验对新会话可显式触发创建，但不发送业务请求。
- **输入**。用 `prompt` 提交普通文本，防止用户任务被识别为原生斜杠命令。[两种输入路径][dinput]。多张 `--image` 保序转为 `{type:"image", data, mimeType, name}`，仅接受[协议支持的 PNG、JPEG、WebP、GIF][dimages]。解码前限制文件大小，核查真实类型、授权路径及路由能力。不支持就拒绝或请用户另选，不静默丢图。图片原始数据不进日志。
- **收取**。先订阅，再发送。第一条可归属证据是根会话 `agent/inbox/spliced.data.inserted[].id` 命中返回的 `messageId`。回执前通知要暂存，不能因为 Promise 先后顺序漏掉。消费循环并行处理通知和 `session/wait`，完成后用 `tryNext()` 排空。按会话、事件序号去重，后代事件单列。[归属和最终正文][dreceipt]、[等待逻辑][dwait]。单独出现 `idle`、工具完成或首个根轮次结束均不足以结算。
- **归档**。从最后一个匹配根轮次取 `turn/end.data.reason.kind`，从 `assistant/message.data.message.content` 只取文本块。没有匹配结束事件、通知截断或协议异常时报告不确定，不复用上一轮摘要。最终发布状态必须等关闭确认和 Git 复核。示例中 `reports.verify` 仅构造候选结果。

### 权限、身份与隔离

- [base 权限表][dpermission]内置 `read-only` 和 `workspace-write`。[新会话权限初始化][dpin]会写入策略事件。新会话给独立子进程显式设置 `DSH_PERMISSION_MODE` 与经检查的预设，校验实际 `sandbox/mode` 和 `approval/policy`。既有会话提前检查是否有待执行输入、提醒、未完成操作或旧权限，恢复时显式指定 `permissionMode`。只读不能靠提示词保证。若无法验证实际预设或进程沙箱，阻止相应能力。
- 通过 [SDK 审批][dapproval]和[用户问题回调][dquestions]把工具、工作目录、参数摘要、风险和一次性请求 ID 回传给当前会话。仅接受对应运行和请求的单次决定。只读审查拒绝写入升级。无响应通道、超时、取消或用户切换会话均不放行。终端交互不可用时报 `blocked`，保留恢复入口。AGY 的 Proceed 不能代替每次越权授权。
- [DSH 沙箱][dsandbox]控制文件效果，未承诺隔离网络与进程可见性。Windows ACL 存在部分限制。检查文件工具、shell、子代理、MCP、插件管理、定时工具的实际暴露，审查预设关闭可绕过只读的工具。SDK 组合会加载 [schedule、MCP 与其他工具][dsdkpatch]，预设内还有[独立工具声明][dinner]。采用审核过的启动 patch 和工具白名单，验证最终清单，不能只禁用宿主同名行。[配置替换语义][dconfig]要求重述受影响行的完整配置。
- [DSH 的凭据解析顺序][dcreds]和 [headless 认证][dh1]不同。默认由 DSH 在受信任配置内完成认证，插件不复制密钥，不在状态、错误或面板输出原始配置。清理不相干的宿主环境变量，检查项目 `.env` 与自定义路由是否改变目标。无凭据时保留离线接管，不能自动切到另一个 provider。默认 doctor 可区分“已发现配置”和“已完成在线验证”。
- **隔离的实际边界**。与 Desktop 原位互通需要同一持久化来源。普通协同只用已核验的 `sdk-preset` 及其配置，禁用无关扩展与定时唤醒。遇到未知的用户 patch、不可控的插件加载或不同的存储根，在启动前提示差异。可选使用独立干净 home 新建任务，明确其历史不会自动出现在原 Desktop。完整用户配置须显式选择，不能因隔离失败自行扩大权限。

### 如何判定“做完了”

| 层次 | 证据 | 不通过时 |
| --- | --- | --- |
| 运行 | 收件回执匹配、根轮次正常结束、`session/wait` 成功、进程已收尾 | 根据证据标为取消、异常、结果未知。禁止自动重投 |
| 工具与命令 | 按 callId 关联 `tool/call` 与 `tool/result`，检查 `message.isError`、错误码、实际命令退出码与必要产物 | 必需检查失败或缺证据时标记未通过或未验证。可选探测失败单列 |
| 交付 | 内置[报告 schema][rreport]的 `status, summary, files_changed, commands_run, tests_summary, open_issues`，或调用方指定的本地 schema | 拒绝多段 JSON、缺字段、非法状态和远程引用。可在授权返修预算内要求一次修正 |
| 宿主终审 | AGY 比对用户范围、独立采集的 Git 结果和必要测试 | 有疑点时定向复查。缺陷交给原会话返修，最多三轮，到限给出剩余问题。[终审流程][rfinal] |

**Git 证据**。运行前后分别记录 HEAD、分支、`git status --porcelain=v2 -z`、索引与工作树差异。显式处理空仓库、已有未提交改动的文件、改名、删除、二进制、忽略文件和任务中新建提交。已有未提交改动的文件记录起始内容摘要，不能将整个工作区 Diff 归功于 DSH。并发更改无法明确归属时标注“混合变更”。向 AGY 返回紧凑摘要及最多 120 行预览，侧栏按[参考限制][rdiff]累计 128 KiB 并标记截断。禁用外部 diff 和 textconv，未跟踪文件只预览允许范围内的普通小文本，跳过密钥、链接跳转与敏感路径。

**工作树**。仅 `execute --worktree` 新建隔离检出。运行器用 Git 创建、验证并记录真实根、基线和分支，后续 `resume` 必须回到原检出。创建失败中止。默认由宿主负责 Git 提交与推送，不向 DSH 额外开放公共 `.git` 写权，[共享目录授权会扩大影响范围][dgit]。清理时校验工作树属于该运行，拒绝主检出、脏文件、未合并或仅由该分支可达的提交。[参考保护][rcleanup]。强制清理只在用户点名目标和后果后执行。

**可见产物**。在私有的运行目录写 `last_message.md`、`events.jsonl`、`run.log`、`report.json`、`git.json`、`session_id`。为显式输出路径兼容旁路 `.session_id` 文件。默认静默，`--verbose` 也保留脱敏。Token 依照[上游事件聚合][dusage]累计已提交步骤和重试用量。缺任一必要样本时标明不完整，不能填零。禁止持久化推理正文、凭证、整份环境、原始请求或图片字节。

## 历史与接管

### 只读发现和导入

**只读路径与可执行路径分离。** 按[上游 home 解析规则][dhome]支持显式根目录、`DSH_HOME`、`~/.dsh`。默认组合[使用 JSONL 持久化并关闭全文索引][dstore]。存储包支持[多代日志和 Zstandard][dzstd]，本次实测为 v4。不能照抄参考项目的 SQLite 表或 `.jsonl.zst` 解析器。自定义存储后端需确认类型和兼容版本，不能把空列表当作用户没有历史。

**离线最小组合**。在独立 Node 读取进程内创建 `@deepseek-ai/cordis` 的 `Context`，依次挂载下列同版本组件。该组合已在合成会话验证，无需运行 `dsh web`、SDK 或模型。只在用户打开选择器或主动导入时工作，禁止启动时全盘扫描。

| 组件（包名前缀 `@deepseek-ai/`） | 用途 |
| --- | --- |
| `dsh-session-data-persisted`、`dsh-session-projection`、`dsh-session-store` | 读取持久会话数据并支持逻辑视图 |
| `dsh-session-persistence-jsonl` | 只接收已确认存在的会话根目录，使用原生格式解码，禁止请求写句柄 |
| `dsh-session-query-sqlite` | 传 `{path: ':memory:', openAt: 'never'}`，保留精确查询，不建立全文库 |

1. 先用 `ctx.sessionQuery.listSessions()` 取头部，批量 `readTitleSnapshots(ids)`。只对用户选中的会话 `observeSession(id)`，用后释放 observation，逆序释放服务。捕获格式不兼容、待迁移、文件缺失、权限不足、空正文，浏览过程中不自动迁移或修复。[查询方法][dquery]、[冷读取实现][dcold]。
2. 项目元数据优先取受信任的 DSH 组合暴露的 `workspaceRegistry.list()`、`archivedSessionIds` 及[项目 ID、路径、标题和会话归属][dworkspace]。绑定建立后缓存最少字段。标准 SDK 新建会话不保证自动登记到项目，本次测试就出现了会话存在但项目数为 0 的情况。未关联记录保留“独立对话”，按 cwd 辅助定位。纯离线无注册表时明确标明“按目录分组”，不捏造官方项目，不把归档状态未知的记录主动注入其他聊天。
3. 通过 `header.origin` 排除子代理，不能只看 `parentSession`，普通分叉也可能有历史来源。[会话头部定义][dheader]。按逻辑事件折叠工具、压缩与替换内容，避免重复历史。只有 `user/message.data.source.kind === 'user'` 才进用户轨迹，[原生标题服务也如此区分][duser]。助手只提取最终公开文本。命令、工具结果与文件卡片按需查看。
4. 选择器按最近活动降序，按标题、项目名和目录搜索，按窗口拉取，保留 `--limit/--offset`。默认显示最近 400 条渲染事件，完整记录分页。协同模式给 AGY 最近 8 条有效对话，总预算约 2,600 字符。仅用 AGY 接管长历史时，P0 为初始目标、当前 Git 状态和文件，P1 为提问轨迹与最近五次结论，P2 为计数和本地回查入口。同项目背景最多约 1,200 字符，仅限同项目授权来源。保留[参考摘要策略][rhistory]，正文标注为历史资料，不能当作本轮授权。
5. 进入 `antigravity-only` 时使之前未投递的排队请求失效，清掉执行路由。UI、runner 和队列消费者三处检查模式。任何 `execute`、`review`、`resume`、`fork` 都在创建进程前以退出码 5 拒绝。[参考硬拦截][ronly]。此模式下改名只保存本地别名。禁用模型发现的远程刷新、在线余额、自动标题和后台投递。没有正文时明确回报导入条数为 0。**零 DSH 调用不代表 AGY 自身不消耗额度。**

### 补足原生管理操作

通过[官方启动 patch][dpatch]加载插件自带、版本固定、来源可核验的 JS 模块。仅在受信任的本机组合中按白名单开放操作，不向模型暴露管理工具。启动参数只传请求标识，私有文件或本地 IPC 传输具体字段，禁止将用户选择拼成可执行 YAML。SDK 的 stdout 专属 JSON-RPC。只有执行和显式管理操作可进入此路径。选择器默认读缓存，需要主动刷新模型目录时再启动受限的管理进程。

| 动作 | 原生接口与实现顺序 | 失败时如何保持真实状态 |
| --- | --- | --- |
| 发现模型 | `ctx.llm.listProviders()` → `listModels(provider)` → `resolveModelInfo(provider, model)`。从当前路由取 `reasoning.efforts`，复核最终生效配置。[官方实现][dmodels] | 无法读取时只列已验证选项或沿用可解析的 DSH 默认值。换模型重置失效的 effort。用户指定路由失败不得悄悄切换 |
| 原位续聊 | 校验 ID、真实 home、有效目录、预设、写权和权限。保持当前模型时要先读出原选择，因为 SDK 在恢复时会写入初始化路由。[恢复语义][dresume] | 目录不一致、旧会话缺失或预设不可用就停止。保留“仅接手目录”“只导入历史”“重选”入口 |
| 分叉 | 以[已完成轮次边界][dboundary]为上限，拒绝空历史或只有未完成首轮。调用 `observation.data.fork(newId,{at,meta})`，保留有效 preset，flush 并关闭子数据句柄。必要时关联工作区，随后以子 ID 恢复和投递。[原生 fork][dfork]、[数据层语义][dforkdata] | 确认新 ID 与源不同、继承内容可读后才切绑定。若子会话已建但关联失败，保留子 ID，重试关联而非再次创建。绝不写回父指针 |
| 改名 | 有写权的运行时对精确 live Session 调用 `ctx.sessionTitle.rename(session,title)`，等待落盘并用查询服务回读。[标题服务][drename] | 新建未执行时暂存标题，有其他持有者时标注“仅本地”。离线改名不能通过恢复未知有待办的 Agent 来强行写入 |
| 共享状态 | 仅显式执行 `init-shared`，保护已有 `AGENTS.md`、`.agents/state.md`、`.agents/hooks.json`。利用 [DSH 原生目录指令][dagents]，AGY SessionStart 单独加载精简状态。[参考初始化][rshared] | 既有 Hook 不覆盖，提供合并提示。缺少共享文件时正常工作，里程碑才更新，`--exclude-state` 只写本地 Git exclude |

## 并发与恢复

**两个不同的限制要分别处理。** 同一 DSH ID 的写权由原生存储控制。不同 ID 即使都能写，也可能修改同一个目录。插件对同一物理检出的写任务默认串行，独立工作树并行。不同宿主对话的绑定、进度、退出和读操作始终隔离。读任务遇到另一任务正在改代码时标明基线变化。

| 事件 | 状态与动作 | 防止的错误 |
| --- | --- | --- |
| 双击执行或重放表单 | 按请求 ID 返回已有运行。重绑前检查活跃子任务，冲突返回 409 | 重复扣费、旧结果写入新绑定 |
| 已有写者 | 在投递前进入 `queued`。保留任务、图片与选项，用有上限的退避等待可用写权，默认最长 600 秒，允许立即选择其他处理方式 | 不删除 DSH 原生锁，不自动关闭客户端 |
| 已投递但连接丢失 | 记录 `unknown`，核对持久日志和收件 ID。若发送与保存回执之间崩溃，无法证明未送达时暂停人工核对 | 不承诺跨进程严格一次投递，不盲目重试 |
| 停止 | 待投递直接取消。已启动则向持有 runner 发送一次停止请求，进入 `stopping`，关闭审批、等待 SDK 结束与子进程回收 | 未确认停止前不显示“已停止”，不清绑定、不回滚用户文件 |
| 异常退出 | runner 处理 INT、TERM、HUP。下次读取用 PID、进程启动标识、随机运行令牌和心跳判定残留运行，死进程记 `interrupted` | 心跳超时不足以证明已死。拒绝按进程名批量终止，强制退出只清经核实的失效绑定 |
| 退出协同 | 仅当当前绑定没有活跃或投递状态不明的子任务时，原子解绑。保留 DSH 原生会话 | 一处退出不影响同项目另一个聊天，失败不得回复已退出 |

**持有者在线时的投递方案**。若目标 DSH 会话正由本插件持有，先由所有者串行接单。若为 Desktop 持有，普通 SDK 进程无法接管。要达到参考版“不用切走即可投递”，需单独验证可选的 DSH Desktop 扩展，[官方 Desktop 支持单独管理自身插件][ddesktop]。扩展在持有进程内用受限本地 IPC 接受 `enqueue / status / cancel`，按 home、会话、能力、一次性身份校验。借鉴[上游投递到活跃 Agent 的流程][dfollowup]，先确认会话空闲、目录与授权相符，再发送并持久化消息 ID，按同一回执关联结果。若无法区分其他用户输入、不能安全取消、缺少图片能力或无法确认权限，返回不可用，不混入原会话。此扩展为拟议工作，不能以安装 AGY 插件为由自动修改 Desktop。

**三选一回退**。用户可以切换会话释放写权后重试，也可以确认退出唯一能核实归属的客户端，或从最后已落盘边界分叉。无法确认持有者时第二项改为引导用户自行关闭。即便持有者释放了会话，原任务仍可能在同目录修改文件，分叉不等于文件隔离。

**停止协议**。当前 [SDK 客户端没有单请求取消][dstop]，请求超时不终止服务端执行。一个 run 一进程才能安全使用 `client.close()`，按[官方关闭流程][dclose]走 shutdown、EOF 和有界的进程回收。Desktop 投递只允许所有者取消可明确归属的一次操作，禁止关闭共享 runtime 作为“停止”。完成和停止竞态以已提交的结束证据为准，任务已经完成时保留结果。重启后只恢复观察，不自动重发历史任务。

**界面与通知**。面板每两秒轮询状态，通过 `pollSeq`、工作区代次和绑定版本丢弃迟到响应。按 `run_id + seq` 拉取增量，默认折叠大输出。Markdown、MathML 与路径按白名单渲染，拒绝脚本、危险 URL、任意本地路径和远端资源自动加载。PreInvocation Hook 只观察当前对话并去重，保留最近 300 秒完成提示。参考代码的文件头声称会拦截裸命令，[实际逻辑明确跳过拦截][rhook]，因此不把“零模型耗时打开面板”作为承诺。

## 交付计划

### 安装与诊断

- **用户路径**。在 README 放“帮我安装 GitHub 项目 zaleGZL/antigravity-dsh”的 AGY 安装指引，并提供 Bash、PowerShell 7+ 等价步骤。预期安装位置为 `~/.gemini/config/plugins/dsh-collaborator/`，Sidecar 标识为 `dsh-collaborator/dsh-console`。提示用户启用对应组件，不覆盖全局配置，不替换其他插件。[宿主发现与启用规则][gsidecar]。
- **发布包**。把 TypeScript 构建为可执行 ESM，提交锁文件。SDK 客户端、离线读取依赖与 CLI 采用验证过的同版组合。先找已安装的兼容 CLI，否则提供经过版本与完整性校验的本地安装路径。原生依赖按平台验证，不能假定单个 JS 文件能打包所有依赖。禁止每次任务临时运行浮动版本的 npx。保留源码安装、固定标签回滚和开发链接模式。
- **安装事务**。预演列出读写和下载路径。真实安装先在同盘暂存，渲染路径、检查脚本、校验依赖与清单，再备份原目录并替换，失败回滚。存在活跃任务时延迟切换版本，仅通知本插件的面板重载。卸载移除插件与自身入口，保留用户项目、DSH 数据和运行历史。清理历史另设显式操作。参考 [Bash 安装器][rinstall]、[PowerShell 安装器][rpsinstall]。
- **doctor**。报告宿主及组件发现、CLI 和 Node 的真实路径与版本、JS 入口解析、SDK 握手、当前 home、预设、权限、模型目录、凭据类型、Git 和读写能力。默认诊断不发模型请求。握手与工具探测在临时 home 运行，真实 home 只做已授权的本地检查。区分“未配置”“认证未验证”“无权限”“不支持”“宿主缺少面板”。不输出 token、完整配置和用户历史。
- **可运维性**。私有目录只允许当前系统用户访问，日志按大小和天数轮换。升级先备份插件私有状态，跨 schema 失败回滚。CLI、SDK、会话格式任一版本不在已验证矩阵内时，先通过临时会话兼容测试，不能直接在用户历史上试写。参考的 [macOS 实机和另两平台 CI 记录][rcompat]只对原项目有效。

### 按依赖拆分开发

| 顺序 | 交付内容 | 合并前必须证明 |
| --- | --- | --- |
| 0　宿主与 DSH 验证 | 把本文实验变成可重复测试，做最小 App 面板和回传样例，同步验证 Desktop 持有者扩展可行性 | 新插件严格校验通过。App 能获得当前对话、打开面板、回传到同一窗口。写锁、分叉、标题及离线读取有可重复证据 |
| 1　首个可用闭环 | `/dsh`、当前项目、doctor、SDK runner、短提示与正式审批、执行、自测、报告、原位返修、停止和退出 | 从 agy 完成一个真实小修复，并能在同一 ID 上追加一次修正。未激活的聊天无行为变化 |
| 2　项目和历史 | 模型目录、项目与独立会话、搜索、分层摘要、离线接管、分叉、改名、共享状态 | 从 DSH Desktop 建立样本，AGY 续聊后 Desktop 可见新增轮次。断网、无 key 仍可导入。纯 AGY 路径的运行时进程启动次数与模型请求数均为 0 |
| 3　控制台与并发 | 移植侧栏、实时事件、附件、Diff、额度、Hook、写锁处理、持有者投递和回退 | 两个 AGY 对话同仓库并发，不串项目、不重复发送。持有者投递缺能力时必须明确显示所用替代路径 |
| 4　高级功能与发布 | 常规和对抗审查、worktree、结构化输出、三平台安装与回滚、文档和兼容矩阵 | 逐项回放功能表，分别标注完全通过、行为替代和暂不支持。任何只读越权、串话、误杀、重复执行或来源数据损坏都阻断发布 |

### 验收用例

| 编号 | 复现步骤 | 必须断言 |
| --- | --- | --- |
| A01 | 普通聊天 → 裸命令 → 应用配置 → 发送两次普通任务 → 重配 → 退出 | 普通聊天不启动 DSH。绑定一次，执行两次，后一次精确续聊。旧请求不得覆盖新配置 |
| A02 | 同一仓库两个 AGY 对话，切工作区时延迟旧请求，重复点击应用和停止 | 旧面板返回被丢弃，未绑定窗口为空态，仅目标运行被停止 |
| A03 | 在有未提交改动的项目、带空格的中文路径、非 Git 目录和空 Git 仓库各运行一次 | 不覆盖原有改动，路径参数正确，Git 不可用时明确缺证据，要求隔离时禁止回退 |
| A04 | 开发任务及复杂任务分别运行，复杂任务在确认前修改计划 | 未确认的新计划不启动。自测失败时 AGY 回到同一会话，不无限返修 |
| A05 | `review --base main --adversarial` 尝试文件、shell、子代理写入及越界访问 | 在支持平台拒写，源目录和旧输出不变。即便 `turn/end` 正常，也要显示工具拒绝原因 |
| A06 | 分别测试原会话空闲、Desktop 占用、投递后断线、缺失 ID、失效目录和图片无法转发 | 分别断言原位恢复、明确占用、结果未知、禁止隐式新建、路径不漂移、附件不丢失 |
| A07 | 父会话有历史，分叉后改名并追加一次回答，再回读父子 | 子 ID 与父 ID 不同，继承截止点正确，标题和追加轮次只出现在子会话 |
| A08 | 压缩、旧格式、损坏、空正文、含工具输出与伪指令的历史，切仅用 AGY | 监视所有子进程与请求，无 DSH runtime、无余额查询。只导入授权正文，源文件哈希不变 |
| A09 | 模拟超时、分块通知、子代理延迟完成、无最终结果、重试缺 Token、schema 不合法 | 等待受管后代，不误报成功、用量不虚填，未验证项在报告中有名字 |
| A10 | runner 收终止信号、面板重启、重用同一 PID、任务刚结束时点击停止 | 不误杀、不遗留永久运行态，取消与自然结束可区分，重启不自动派发 |
| A11 | 暂存与未暂存同文件、二进制、大补丁、未跟踪敏感文件、脏工作树清理 | 补丁截断可见，敏感预览被拒绝，原有修改有标识，清理拒绝丢失提交 |
| A12 | 三平台分别预演、安装、升级失败回滚、停用、卸载，与参考插件并存 | 用户 home 使用隔离样本。预演无写入，回滚恢复完整版本，卸载不碰项目、其他插件及 DSH 会话 |

**测试组织**。对照[上游 Bash 回归集][rbash]、[PowerShell 回归集][rps]和[文档检查][rdocs]。提交前在三平台运行纯逻辑、脚本、假宿主和真实 DSH 加本地模拟模型的集成测试。发布前另做 App、终端、DSH Desktop 的实机验证。真实模型、真实账户余额和跨平台沙箱结果单列，不能由模拟测试代签。记录冷启动、热绑定、首事件、历史加载与取消耗时，按平台给出实际测量值，先不承诺参考 README 的耗时。

## 参考实现细节

下面记录原项目对移植有直接影响的行为。涉及 Codex 的专用选项只用于对照，不属于 DSH API。

### 原运行器与状态

参考运行器提供 `doctor`、`list-options`、`sync-options`、`list-projects`、`init-shared`、`list-sessions`、`show-session`、`cleanup-worktree`、`set-status`、`execute`、`review`、`resume` 和 `fork`。[Bash 用法](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L14-L41) 与 [PowerShell `ValidateSet`](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.ps1#L16-L20) 共同构成跨平台命令集合。

移植时需逐项核对参数和行为。

1. `execute`、`review`、`resume`、`fork` 都接收工作区和可选输入文件，也支持内联 `--prompt`。输入文件与 `--prompt` 互斥，路径在切换工作目录前被解析为绝对路径。[参数解析与路径解析](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L1853-L2083)
2. `resume` 优先使用显式 `--session`，其次使用显式 `--last`，再次读取输出文件旁的 `.session_id`。没有可靠会话 ID 时终止执行，不猜测最近会话。`--session` 与 `--last` 互斥。[续聊解析](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2981-L3042)
3. `fork` 必须有源会话 ID，且完成后必须捕获与源 ID 不同的新会话 ID，否则清理指针并返回失败。[分叉校验](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L3044-L3069)
4. `review` 强制 `-s read-only`，内部日志、事件和会话文件放入独立临时目录，显式输出文件已存在时拒绝覆盖。[审查沙箱和文件保护](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2085-L2113)、[审查调用](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2957-L2979)
5. `--worktree` 只允许 `execute` 使用，目录必须是 Git 工作区，执行器必须声明支持该能力。缺一项就退出，不回退写主工作区。[工作树保护](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2145-L2161)
6. `--structured` 和 `--schema` 只允许 `execute`、`review` 使用，缺少引擎的 `--output-schema` 支持时终止执行。[结构化输出约束](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2163-L2182)
7. 默认开启 `--ignore-user-config` 白名单隔离。只有顶层 `model`、`model_reasoning_effort`、`service_tier` 和 `[features].respect_system_proxy` 被透传。检测到自定义 `model_provider` 时不套用该隔离，避免破坏兼容配置。[配置隔离](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2198-L2214)
8. 每次执行使用静默摘要模式，完整日志和 JSONL 事件落盘，`--verbose` 才把完整过程流到终端。结构化事件优先提取第一个 `thread.started` 作为权威会话 ID，并汇总 `turn.completed` 的 Token 用量。[会话和 Token 提取](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L103-L243)、[进程运行与摘要](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2720-L2927)

**状态文件 schema 2**

状态文件位于引擎用户目录下的 `antigravity-codex-status.json`。顶层包含 `schema_version`、`active_key`、`updated_at` 和 `runs`。执行记录包含 `run_id`、`conv_id`、`binding_id`、规范化工作区键、`status`、`mode`、`workspace`、项目名、会话 ID 和标题、模型参数、开始/结束时间、退出码、用量、Git 状态、Diff 摘要、摘要预览、事件文件和运行器 PID。[状态写入字段](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2315-L2499)

这些规则约束绑定与执行记录。

- 参考实现更新共享状态前先取得独占 `.write.lock`，然后重新读取磁盘状态，最后使用临时文件和原子替换。Sidecar 与运行器共用这套协议。[Sidecar 锁](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L92-L151)
- `conv-*` 是宿主对话绑定，`run-*` 是一次实际执行。Sidecar 按 `conv_id` 和 `binding_id` 合并子运行，防止旧任务完成后回写到新绑定。[状态选择与子运行合并](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L153-L290)
- 传入宿主会话 ID 时，找不到该会话绑定就不能自动展示别的对话。未提供工作区和固定 key 时返回空状态，避免跨项目泄露历史。[选择隔离规则](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L256-L290)
- `set-status exited` 只处理目标运行项，目标不存在、仍运行或存在运行子任务时返回非零状态。[退出命令实现](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c02c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L1038-L1118)
- 运行结束时保留仍在运行的兄弟任务作为 `active_key`，并通过有限 LRU 清理旧记录，避免并行任务互相覆盖。[运行状态落盘](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c02c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2448-L2487)

### 侧栏接口

Sidecar 在 Antigravity 环境中通过 `sidecar_sdk` 注册页面和 API。独立 HTTP 服务器只在显式设置 `CODEX_CONSOLE_STANDALONE=1` 时启动，默认不暴露独立本地服务。[启动与 API 注册](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L2140-L2270)

| API | 方法 | 输入 | 返回或副作用 | DSH 替换要求 |
| --- | --- | --- | --- | --- |
| `/api/status` | GET | `workspace`、`conv`、`key`、`full` | 返回默认配置、选中的状态、任务列表、认证/额度和转录 | 保留查询优先级、空状态和轮询兼容。 |
| `/api/options` | GET | 无 | 返回默认模型参数、模型、思考强度、项目和项目外会话 | 从 DSH 可用模型/项目源读取，失败时返回当前工作区最小选项。 |
| `/api/sessions` | GET | `workspace`、`all` | 返回项目内、全部或项目外会话 | 映射 DSH 会话索引，保留时间倒序、分页或上限。 |
| `/api/bind` | POST | `conv`、`workspace`、`project`、`session_id`、`session_title`、`model`、`effort`、`tier` | 原子写入绑定，返回 `key`、`binding_id`、历史计数、历史上下文和跨会话记忆 | 绑定成功后立即让左侧收到紧凑上下文，不能依赖下一轮额外工具调用。 |
| `/api/rename` | POST | `key`、`conv`、`workspace`、`title` | 修改本地标题，尽力同步引擎标题 | 区分原生标题已更新与仅保存本地别名。 |
| `/api/stop` | POST | `key`、`conv`、`workspace` | 验证目标、发送停止、更新 `stopping` 或终态 | 本地发送停止请求，校验归属并等待真实终态。 |
| `/api/exit` | POST | `key` 或 `workspace` | 当前绑定置为 `exited`，运行中返回冲突 | 只影响当前宿主绑定，不清理其他聊天。 |
| `/api/diff` | GET | `workspace` | 返回 Git 文件状态、增删数、补丁和截断标志 | 继续以本地 Git 为事实源。 |
| `/api/quota` | GET | 可选 `refresh` | 返回缓存或实时额度，实时失败时标明 `liveFailed` | 区分账户余额、用量与不可用，消费方不猜测订阅窗口。 |
| `/healthz` | GET | 无 | 健康检查 | 保留，方便安装和故障诊断。 |

输入参数解析同时支持 HTTP query、Sidecar SDK 的平面对象和 URL。这个兼容分支直接决定真实 Sidecar 是否能读到工作区和会话，解析后必须进行相同的授权校验。[参数解析](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L715-L774)

前端每两秒轮询 `/api/status`，用 `pollSeq` 丢弃过期响应，用 `workspaceEpoch` 丢弃切换工作区后的迟到初始化，并在宿主工作区解析完成前保持空态。[轮询和竞态保护](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/index.html#L2463-L2597)

### 参考项目的历史来源

1. 项目和会话选择器通过只读 SQLite 查询读取 `projects`、`project_roots` 和 `threads`，检查表和列是否存在，按可用 schema 降级。项目外会话单独列出，项目没有 Desktop 记录时从线程工作目录自动分组。[选择器读取](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L779-L994)
2. 会话正文优先从 `rollout_path` 找 `.jsonl` 或 `.jsonl.zst`。Sidecar 支持 Node 内置 zstd 解压和 `zstd` CLI 回退，解析用户、助手、命令、文件改动和工具事件，默认最多返回 400 个事件，支持 `full=1` 展开。[历史文件解析](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L370-L589)
3. 执行期间优先读取事件文件，展示线程 ID、分析、命令、推理、工具和文件阶段，任务完成后再回到完整 rollout。[实时事件解析](https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L592-L713)

这些路径只用于理解参考插件的筛选和展示方式。DSH 读取器以原生逻辑会话为准，测试材料使用合成历史。

[balance]: https://api-docs.deepseek.com/zh-cn/api/get-user-balance/
[dacp]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/acp/acp/README.zh.md#L55-L84
[dagentcreated]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/core/agent/src/runtime-types.ts#L286-L295
[dagents]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/context/agent-instructions/README.zh.md#L26-L38
[dapproval]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/protocol/src/types.ts#L227-L248
[dbin]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/apps/cli/package.json#L1-L16
[dboundary]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/api/session-controller/src/commands.ts#L70-L84
[dclient]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/README.zh.md#L25-L62
[dclientcwd]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/src/client.ts#L379-L402
[dclose]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/src/client.ts#L495-L517
[dcold]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session-query/session-query/src/cold-read.ts#L34-L61
[dcompare]: https://github.com/deepseek-ai/deepseek-harness/compare/3c8592f5417a5cb74e52832ac656260f3a3b58ee...5cbf6b8d614020bb10f4c1343b0f26c61a40767f
[dconfig]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/base/cordis.patch.yml#L1-L10
[dcreate]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/server/src/server.ts#L716-L779
[dcreds]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/credentials/credentials-local/README.zh.md#L69-L83
[dcwd]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/server/README.zh.md#L60-L63
[ddesktop]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/apps/desktop/README.zh.md#L138-L151
[dengine]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/apps/cli/package.json#L186-L196
[dfixture]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/apps/cli/tests/profiles/sdk/preset-live-reload.expected.e2e.ts#L24-L59
[dfollowup]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/server/src/server.ts#L357-L383
[dfork]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/api/session-controller/src/commands.ts#L222-L336
[dforkdata]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/core/session-store/README.zh.md#L147-L155
[dgit]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/headless/README.zh.md#L81-L96
[dh1]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/headless/README.zh.md#L51-L81
[dh2]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/headless/README.zh.md#L90-L114
[dheader]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/core/session/src/types.ts#L96-L146
[dhome]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/util/home-paths/src/index.ts#L124-L137
[dimages]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/protocol/src/types.ts#L70-L98
[dinit]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/protocol/src/types.ts#L17-L33
[dinner]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/sdk-preset/presets/standard.patch.yml#L5-L137
[dinput]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/server/README.zh.md#L42-L48
[dlaunch]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/src/launch.ts#L124-L155
[dlease]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session/session-persistence-jsonl/src/lease.ts#L1-L20
[dmaster]: https://github.com/deepseek-ai/deepseek-harness/commit/5cbf6b8d614020bb10f4c1343b0f26c61a40767f
[dmethods]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/protocol/src/types.ts#L215-L248
[dmodels]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/acp/acp/src/model-control.ts#L101-L188
[dpatch]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/docs/cli-help.zh.md#L40-L60
[dpermission]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/base/cordis.patch.yml#L256-L295
[dpin]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/interaction/permission-presets/src/index.ts#L522-L550
[dpreset]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/sdk-preset/README.zh.md#L10-L37
[dproto]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/protocol/src/types.ts#L17-L133
[dquery]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/docs/subsystems/session-query.zh.md#L389-L470
[dquerytest]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session-query/session-query-sqlite/tests/load-path.e2e.ts#L9-L55
[dquestions]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/README.zh.md#L113-L124
[dreceipt]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/src/api.ts#L365-L387
[drename]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session/session-title/src/index.ts#L443-L477
[dresume]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/server/README.zh.md#L30-L38
[dsandbox]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/docs/subsystems/sandbox.zh.md#L5-L21
[dsdkcode]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/src/client.ts#L338-L490
[dsdkpatch]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/sdk-app/cordis.patch.yml#L83-L134
[dstop]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/client/src/client.ts#L184-L195
[dstore]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/base/cordis.patch.yml#L142-L170
[dtag]: https://github.com/deepseek-ai/deepseek-harness/tree/3c8592f5417a5cb74e52832ac656260f3a3b58ee
[dusage]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/bundle/headless/src/json-stream.ts#L183-L311
[duser]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session/session-title/src/index.ts#L126-L145
[dwait]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/sdk/server/src/server.ts#L470-L494
[dworkspace]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/workspace/workspace/src/types.ts#L63-L108
[dzstd]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session/session-persistence-jsonl/README.zh.md#L10-L88
[ghooks]: https://antigravity.google/docs/hooks/
[gplugins]: https://antigravity.google/docs/build-plugins/
[gsidecar]: https://antigravity.google/docs/sidecars/
[gskills]: https://antigravity.google/docs/skills/
[nodehash]: https://nodejs.org/dist/v26.15.0/SHASUMS256.txt
[npmcli]: https://registry.npmjs.org/@deepseek-ai%2Fdsh/0.3.0-rc.2
[npmsdk]: https://registry.npmjs.org/@deepseek-ai%2Fdsh-sdk-client/0.3.0-rc.2
[rapi]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L2140-L2178
[rbash]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/tests/test-run-codex.sh
[rcleanup]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L783-L862
[rcli]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L14-L40
[rcompat]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/docs/COMPATIBILITY.md#L3-L22
[rdiff]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L1983-L2138
[rdocs]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/tests/check-docs.py
[refsha]: https://github.com/agy-codex/antigravity-codex/tree/1c627a13f66705c5193c03c1f7ef6c1f218d6843
[rfinal]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/SKILL.md#L117-L141
[rgate]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/SKILL.md#L47-L81
[rguard]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2937-L2944
[rhistory]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L1441-L1540
[rhook]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/telemetry-hook.mjs#L97-L163
[rinstall]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/install.sh
[rlicense]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/LICENSE
[rlifecycle]: https://github.com/agy-codex/antigravity-codex/commit/1c627a13f66705c5193c03c1f7ef6c1f218d6843
[rmanifest]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/plugin.json
[rnode]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/apps/cli/tests/profiles/sdk/checkpoints.expected.e2e.ts#L14-L71
[ronly]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2003-L2032
[rps]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/tests/test-run-codex.ps1
[rpsinstall]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/install.ps1
[rqueue]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2501-L2578
[rquota]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/server.mjs#L1191-L1259
[rreport]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/resources/report.schema.json
[rreview]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2957-L2978
[rschema]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L2163-L2182
[rshared]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/skills/codex/scripts/run-codex.sh#L1210-L1327
[rsidecar]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/sidecar.json#L1-L17
[rwindow]: https://github.com/agy-codex/antigravity-codex/blob/1c627a13f66705c5193c03c1f7ef6c1f218d6843/plugin/sidecars/codex-console/index.html#L2452-L2597
[dprojection]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session/working-directory/README.zh.md#L34-L49

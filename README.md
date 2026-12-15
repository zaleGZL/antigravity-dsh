<p align="center">
  <img src="./plugin/assets/logo.svg" width="112" height="112" alt="Antigravity 彩色拱门下的 DeepSeek 蓝鲸" />
</p>

<h1 align="center">antigravity-dsh</h1>

在 Antigravity 中输入 `/dsh`，选择项目和会话，把开发与自测委派给 DeepSeek Harness。Antigravity 负责澄清目标、确认方案和终审。也可以只把本地历史带回当前对话。

当前为开发预览版。macOS 已通过 DSH 子进程验证自定义模型的真实文本请求。Antigravity App 消息回传和 DSH Desktop 在线持有者仍待联调。详见[验证记录](docs/verification.md)。

## 安装

可以直接告诉 Antigravity 使用以下安装要求。

> 从当前 antigravity-dsh 源码安装 dsh-collaborator。检查独立 Node 版本，按 README 构建，预演后安装到当前用户目录，运行 doctor，不改动其他插件或 DSH Desktop。

需要 Node.js `^24.22.3 || >=26.13.1`、npm 和 Antigravity。建议独立的官方 Node 26.15.0。运行时锁定 DSH 与 SDK 为 `0.3.0-rc.2`，无需全局安装 DSH。默认使用 `DSH_HOME` 或 `~/.dsh`。开发和审查可使用 DSH 已配置的自定义模型或官方模型。请在 DSH 的模型设置中管理凭据，不把密钥放入仓库、提示或命令行。

在项目根目录执行。已解压且校验过的发行包可跳过前两步。

```bash
npm ci
npm run build
bash plugin/install.sh --dry-run
bash plugin/install.sh
"$HOME/.gemini/config/plugins/dsh-collaborator/skills/dsh/scripts/run-dsh.sh" doctor
```

Windows 使用 PowerShell 7 或更新版本。

```powershell
npm ci
npm run build
pwsh -NoProfile -File plugin/install.ps1 -DryRun
pwsh -NoProfile -File plugin/install.ps1
& "$HOME/.gemini/config/plugins/dsh-collaborator/skills/dsh/scripts/run-dsh.ps1" doctor
```

安装器将插件放到 `~/.gemini/config/plugins/dsh-collaborator`，保留 `/codex`。安装依赖需连接 npm，预演不下载。安装器记住本次 Node 路径，必要时可显式设置 `AGY_DSH_NODE`。宿主仍需在 PATH 找到用于启动 Hook 和侧栏的 node。重启或重载插件后，在当前对话输入 `/dsh`。环境不兼容时，先看 `doctor` 的修复提示。发现凭据只表示已配置。

## 使用

| 目标 | 在对话中操作 | 终端入口 |
| --- | --- | --- |
| 配置或重选 | 输入 `/dsh`，打开当前对话专属链接 | `select`、`bind`、`confirm` |
| 查找历史 | 按项目、标题或目录搜索，选择独立会话 | `list-projects`、`list-sessions`、`show-session` |
| 继续工作 | 配置后直接描述下一步 | `execute`、`resume`、`fork` |
| 只看历史 | 选择「仅用 Antigravity」 | `bind --mode antigravity-only` |
| 查看结果 | 进度、会话、变更、刷新、余额 | `status`、`diff`、`quota --balance` |
| 审查或隔离 | 要求只读审查或新建工作树 | `review`、`execute --worktree`、`cleanup-worktree` |
| 管理运行 | 改名、停止或退出协作 | `rename`、`stop`、`exit` |

`select` 返回带一小时连接码的面板链接和文字选项。链接只交给发起对话。若宿主未保留查询参数，可在面板内输入同次连接码。关闭侧栏不停止任务。应用后确认消息可重发，服务器只接受一次。完成提示由 `PreInvocation` 在后续对话请求中提供，有效期 300 秒，按运行去重。

### 选择自定义模型

在 DSH 中配置好服务商、模型和默认项后，打开或刷新 `/dsh` 控制台。先选服务商，再选模型，点击「应用到当前对话」。新会话默认跟随 DSH，已绑定的会话继续使用原选择。切换服务商后，图片支持和推理强度随模型更新。模型名中的后缀按原样传递，不自动转换为推理强度。

- `list-options` 在本地解析 DSH 模型目录，`defaultRoute` 表示默认选择。`sync-options` 启动 SDK 核对已注册模型，不发送推理请求。实际可用性需要一次真实请求验证。
- 读取 `$DSH_HOME/profiles/desktop/cordis.patch.yml`，文件不存在时读取 Web 配置，再应用全局配置 `$DSH_HOME/cordis.patch.yml`。支持 `llm-pi-ai` 的服务商字典、单独的 `/provider` 配置行及 `agent-default-model`。运行任务仍使用受限的 `standard` 预设。
- 网关支持 HTTPS 和本机回环 HTTP。使用独立的 DSH 凭据引用，不支持内联认证头、带凭据或查询参数的服务地址，也不向自定义服务商转发官方密钥。自定义模型不查询官方余额。
- 终端可用 `--provider` 和 `--model` 指定实际 ID。同名模型需明确服务商。找不到模型或凭据时先检查 DSH 配置，不会改用官方模型重试。

### 终端示例

下例展示独立终端会话。由宿主驱动时，使用其当前真实对话标识，切勿复制其他对话的 ID。执行命令会使用已配置的模型服务。

```bash
run=./plugin/skills/dsh/scripts/run-dsh.sh
conv="conv-$(uuidgen)"
"$run" select "$PWD" --conv-id "$conv"
"$run" list-options
# 沿用 DSH 默认模型。指定模型时在 bind 后加 --provider 服务商ID --model 模型ID。
"$run" bind "$PWD" --conv-id "$conv"
# 用上一步输出的 receipt 确认配置
"$run" confirm --conv-id "$conv" --receipt "$RECEIPT"
"$run" execute "$PWD" --conv-id "$conv" --request-id task-1 --prompt "解释项目结构"
"$run" resume "$PWD" --conv-id "$conv" --request-id task-2 --input ./task.md --check "npm test"
"$run" status --conv-id "$conv"
"$run" review "$PWD" --conv-id "$conv" --request-id review-1 --base main --adversarial
"$run" exit --conv-id "$conv"
```

- 同一绑定的请求 ID 必须唯一。查询或重放同一请求不会重复派发。`--session` 和 `--last` 互斥，后者仅查当前来源和目录。分叉关联失败时保留子 ID，使用新的请求 ID 和 `fork --reuse-run 原运行号` 重试关联。
- `--prompt`、`--input`、`--stdin` 互斥。`--image` 可重复指定。附件能力按服务商与模型一起校验。无通用加速档位，显式指定不支持的速度将停止。
- 重大变更先审阅方案。明确批准后用 `approve --plan implementation_plan.md --confirmed` 获取一次性批准号。执行时传同一文件、`--risk high` 和 `--approval 批准号`。仅在相同目录及会话使用 `resume --retry-of 运行号` 返修，最多三轮。任务分级和是否批准由宿主及用户负责。
- 遇到 `waiting_user`，通过 `status` 查看请求。在同一对话用 `answer --run-id 运行号 --question-id 问题号`，加 `--allow` 单次同意、`--cancel` 拒绝或 `--answer 回答`。只读审查不授予写入。当前配置禁用额外插件、远程主机、后台命令和子代理工具。
- `review` 和 `execute` 可用 `--structured` 或 `--schema 本地文件`。执行后严格校验，要求生成期强约束时拒绝执行。审查不覆盖已有输出。`--check` 指定需要看到成功证据的确切命令。`--verbose` 将公开进度送往标准错误。结果摘要指向私有目录 `~/.antigravity-dsh/runs/`，默认保留 30 天，材料预算 256 MiB，未结任务保留。
- 仅用 Antigravity 时不启动 DSH 或查询余额。此限制只约束 DSH，宿主自身仍可能消耗模型额度。`--no-isolate` 不放宽权限。Windows 下尚未验证只读边界，当前拒绝审查，开发预设不开放 shell。

### 运行状态与恢复

| 可见状态 | 处理原则 |
| --- | --- |
| 等待写权 | 未送达。默认最多等待 600 秒，`--no-queue-on-lock` 立即报告占用。可停止等待、释放原客户端写权或显式分叉 |
| 已送达 | 有可核实的消息 ID。继续观察当前运行，不新建请求重试 |
| 停止中 | 正在等待所属进程退出或持有者的定向取消确认。停止保留绑定和已写文件 |
| 结果未知 | 可能已发送，禁止自动重试和解绑。先核实原生会话与进程，使用 `reconcile --run-id 运行号 --reason 核对结论 --confirmed` 结束本地待核对状态 |
| 已中断 | 执行器身份失效或缺少正常结束证据。检查原生记录和工作区后决定是否继续 |

所有绑定命令带 `--conv-id`。退出码 0 为操作成功，1 为执行或核验失败，2 为参数或能力不满足，4 为占用，5 为仅用宿主拦截，130 为取消。默认不删原生锁、不关闭未知进程、不提交或推送变更。持有者接入见[协作扩展说明](docs/holder.md)。

## 共享和维护

- 仅在用户主动请求时执行 `init-shared 目录`。创建缺失的 `AGENTS.md`、`.agents/state.md`、`.agents/hooks.json` 与读取脚本。两端按项目约定读取精简状态，支持 SessionStart 的宿主还可在会话开始时读取。已有内容保留，冲突需手工合并。`--exclude-state` 只写 Git 本地排除规则。
- 安装脚本可加 `--symlink` 链接开发版运行时，重新构建会更新链接目标。`--upgrade` 校验后替换，`--rollback 版本号` 恢复已备份版本。备份在 `~/.gemini/config/.dsh-versions`。当前版本不迁移原生数据。未结运行阻止维护。
- `--disable`、`--enable`、`--uninstall` 分别停用、重新启用和卸载组件。保留工作区、历史、备份和 DSH 数据。`--dry-run` 仅输出计划。安装脚本支持 `TARGET_HOME`，插件支持 `AGY_DSH_HOME` 指定私有状态根。
- `npm run check` 执行类型检查、构建、隔离测试和 agy 严格校验。`npm run pack` 在 dist 生成发行包与 SHA-256 文件。`plugin/runtime/` 是构建产物。参考实现与 MIT 声明见 [NOTICE](plugin/NOTICE)，技术依据见[调研](docs/research/antigravity-dsh-implementation.md)。

# 验证记录

验证范围为 macOS arm64、独立 Node 26.15.0、DSH CLI 与 SDK 0.3.0-rc.2、agy 1.5.30、Bash 和 PowerShell 7.7.1。自动化测试只向本机回环地址发送合成任务，使用临时用户目录。没有使用真实账户推理或真实余额。测试样本见 [tests](../tests/)。

## 本次结果

2026 年 12 月 15 日从独立的源码快照执行 `npm ci`、`npm run check` 和 `npm run pack`。26 项测试通过，失败和跳过均为 0。源码和解包安装后的插件均通过 `agy plugin validate --strict --json`，各发现 1 个技能、规则、Hook 和侧栏，检查结果为空。

另在隔离用户目录校验发行包、解压、安装并通过 Bash 新建任务，从 PowerShell 原位继续。两次回执中的原生会话标识一致，本地模拟模型收到两次请求。三平台 CI 配置目前作为模板提供，尚未启用 GitHub Actions。

## 复现

```bash
npm ci
npm run check
npm run pack
cd dist
shasum -a 256 -c dsh-collaborator-0.1.0.tar.gz.sha256
```

建议对干净的源码副本执行上述命令。宿主校验需要安装 agy。安装维护测试只操作临时目录。`tests/baseline.test.mjs` 会明确提示本机没有 PowerShell 的情况。Windows 暂不开放只读审查与 Unix 套接字持有者，相关测试在该平台跳过。

## 验收证据

| 用例 | 测试文件 | 实际覆盖 |
| --- | --- | --- |
| A01 | [SDK](../tests/sdk.test.mjs)、[状态](../tests/state.test.mjs) | 一次确认、新建、保留 ID 的续聊、重放与退出 |
| A02 | [控制台](../tests/console.test.mjs)、[状态](../tests/state.test.mjs) | 模拟宿主、过期版本、跨对话访问、取消、通知 |
| A03 | [证据](../tests/evidence.test.mjs) | 空仓库、非 Git、中文路径、原始索引和混合变更 |
| A04 | [状态](../tests/state.test.mjs) | 批准后改方案、重复提交、返修上限 |
| A05 | [SDK](../tests/sdk.test.mjs)、[证据](../tests/evidence.test.mjs) | 真实只读文件工具拒写，命令和子代理工具未暴露，共同祖先解析 |
| A06 | [持有者](../tests/owner.test.mjs)、[基线](../tests/baseline.test.mjs) | 占用、释放、专用 SDK 进程间收件和取消、能力不符时拒绝投递 |
| A07 | [SDK](../tests/sdk.test.mjs)、[证据](../tests/evidence.test.mjs) | 真实原生分叉、改名、父子隔离，模拟项目关联失败后复用子 ID |
| A08 | [SDK](../tests/sdk.test.mjs)、[证据](../tests/evidence.test.mjs) | 普通与压缩历史、损坏记录、离线接管、比较源目录文件摘要 |
| A09 | [SDK](../tests/sdk.test.mjs)、[证据](../tests/evidence.test.mjs) | 实际 shell 退出码 0 和 7、只读拒写，模拟迟到后代、用量缺失与非法报告 |
| A10 | [SDK](../tests/sdk.test.mjs)、[状态](../tests/state.test.mjs) | 模型挂起时停止、释放写权后继续、进程身份复用与未知送达 |
| A11 | [证据](../tests/evidence.test.mjs) | 未跟踪敏感文件、二进制、超长补丁、脏工作树清理 |
| A12 | [维护](../tests/lifecycle.test.mjs) | 安装预演、链接、检查失败、状态迁移预检和版本替换失败、回滚、停用、卸载及共存 |

## 参考能力矩阵

「已验证」限定于上表的自动化证据。「部分」说明依赖宿主、客户端或外部账户的行为缺少实测。「替代」说明存在明确的能力差异。[三平台工作流模板](ci/check.yml)覆盖 macOS、Linux 和 Windows。启用时需由具备工作流写入权限的维护者将模板放入 .github/workflows/check.yml 并提交。当前没有 Linux 和 Windows 的执行结果。

| 参考能力 | macOS | Linux | Windows |
| --- | --- | --- | --- |
| 唤醒与记忆 | 规则与绑定已验证，宿主触发待联调 | 未验证 | 未验证 |
| 选择器 | 部分，服务商决定速度 | 未验证 | 未验证 |
| 应用配置 | 部分，模拟宿主回执 | 未验证 | 未验证 |
| 分工与门禁 | 批准摘要及返修次数已验证 | 未验证 | 未验证 |
| 四种操作 | 已验证 | 未验证 | 只读审查未开放 |
| 历史接力 | 已验证，限受支持的本地格式 | 未验证 | 未验证 |
| 仅用 Antigravity | 离线读取与拒绝执行已验证 | 未验证 | 未验证 |
| 占用应对 | 替代，专用 SDK 持有者或等待 | 未验证 | 仅等待，未验证 |
| 实时面板 | 部分，静态及模拟宿主验证 | 未验证 | 未验证 |
| 停止与退出 | 已验证 | 未验证 | 未验证 |
| 同步改名 | 原生标题和别名路径，Desktop 刷新待联调 | 未验证 | 未验证 |
| 变更检查 | 已验证 | 未验证 | 未验证 |
| 交付与遥测 | 部分，官方余额仅模拟，缺失用量不补零 | 未验证 | 未验证 |
| 报告约束 | 替代，生成后校验 | 未验证 | 未验证 |
| 双端共享 | 共享文件与本地排除已验证，宿主读取待联调 | 未验证 | 未验证 |
| 安装与升级 | 隔离环境已验证 | 未验证 | 未验证 |
| 三平台 | 两套脚本在 macOS 上对照 | 未验证 | 未验证 |

## 保留限制

- DSH Desktop 0.3.0-rc.2 尚无经本项目验证的插件内按消息独立取消保证。普通安装不修改 Desktop，也不对其声明在线投递可用。详见[持有者协议](holder.md)。
- 宿主发现四类组件不证明 App 已完成真实侧栏回传。未使用真实模型、个人历史或用户项目做写入验证。
- 当前只支持审查过的官方 standard 预设。其他预设、自定义网关或未经核验的扩展受到限制。Windows 开发路径未暴露 shell。文件沙箱不构成完整网络或进程隔离。

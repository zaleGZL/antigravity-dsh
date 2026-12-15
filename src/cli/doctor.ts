import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { dataHome, supported, version } from '../core/common.js'
const req = createRequire(import.meta.url)
export function doctor(env = process.env, node = process.versions.node) {
  const tool = (name: string) =>
    spawnSync(name, ['--version'], { encoding: 'utf8', timeout: 3000 }).stdout?.trim() ||
    '未发现，请安装或检查 PATH'
  const pkg = (name: string) => {
    try {
      return JSON.parse(readFileSync(req.resolve('@deepseek-ai/' + name + '/package.json'), 'utf8')).version
    } catch {
      return '未安装，请重新构建'
    }
  }
  const cli = pkg('dsh'),
    sdk = pkg('dsh-sdk-client')
  const configured = !!env.DEEPSEEK_API_KEY || existsSync(join(dataHome(), '.credentials.yaml'))
  return {
    node,
    compatible: supported(node) && cli === version && sdk === version,
    cli,
    sdk,
    repair: !supported(node)
      ? '使用独立 Node ^24.22.3 或 >=26.13.1，设置 AGY_DSH_NODE'
      : cli !== version || sdk !== version
        ? '恢复锁文件版本 ' + version
        : null,
    agy: tool('agy'),
    git: tool('git'),
    history: existsSync(join(dataHome(), 'sessions')) ? '有历史目录，逐条只读检查格式' : '未找到本地会话目录',
    route: env.DEEPSEEK_BASE_URL ? '指定了服务地址，需校验来源' : 'DeepSeek 官方预设，未联网',
    auth: configured ? '已配置，认证未验证' : '未发现凭据，仍可离线读取',
    permissions: '运行前检查工作目录和预设，审查禁用命令',
    panel:
      env.ANTIGRAVITY_SIDECAR_WEB_PORT && env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN
        ? '宿主环境存在，回传待确认'
        : '未检测到面板，使用文字入口',
    desktop: '未验证协作持有者，默认等待写权',
  }
}

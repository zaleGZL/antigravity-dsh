import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import { createRequire } from 'node:module'
const req = createRequire(import.meta.url)
const pkg = req('../package.json')
const dir = 'plugin/runtime'
fs.writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
fs.copyFileSync('package-lock.json', join(dir, 'package-lock.json'))
const files = {}
for (const entry of fs.readdirSync('plugin', { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name === 'release.json') continue
  const p = join(entry.parentPath, entry.name)
  files[relative('plugin', p).replaceAll('\\', '/')] = createHash('sha256')
    .update(fs.readFileSync(p))
    .digest('hex')
}
fs.writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: pkg.version, files }, null, 2) + '\n')

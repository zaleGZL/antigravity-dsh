import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const { version } = JSON.parse(readFileSync('plugin/plugin.json'))
mkdirSync('dist', { recursive: true })
const name = 'dsh-collaborator-' + version + '.tar.gz'
execFileSync('tar', ['-czf', 'dist/' + name, 'plugin'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
writeFileSync(
  'dist/' + name + '.sha256',
  createHash('sha256')
    .update(readFileSync('dist/' + name))
    .digest('hex') +
    '  ' +
    name +
    '\n',
)
console.log('dist/' + name)

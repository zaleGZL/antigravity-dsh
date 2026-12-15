import { rmSync } from 'node:fs'
rmSync(new URL('../plugin/runtime/', import.meta.url), { recursive: true, force: true })

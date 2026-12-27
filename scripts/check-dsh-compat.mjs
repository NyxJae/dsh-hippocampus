import { readFileSync } from 'node:fs'

const supported = ['0.3.0-rc.5', '0.4.0-rc.1']
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const fields = []
if (Object.hasOwn(manifest.engines ?? {}, 'dsh')) fields.push(['engines.dsh', manifest.engines.dsh])
for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
  if (name.startsWith('@deepseek-ai/dsh-')) fields.push([`peerDependencies.${name}`, range])
}
if (!fields.length) fields.push(['engines.dsh / DSH peerDependencies', undefined])

for (const [field, range] of fields) {
  const versions = typeof range === 'string' ? range.split('||').map(v => v.trim()) : []
  if (versions.length === supported.length && supported.every(v => versions.includes(v))) continue
  const actual = JSON.stringify(range) ?? '缺失'
  console.error(`package.json ${field} 实际为 ${actual}，仅允许 ${supported.join(' || ')}。`)
  console.error('请移除过旧 DSH 宿主专用的兼容代码、依赖和测试。保留必要的数据迁移与权限检查。')
  process.exitCode = 1
}
if (!process.exitCode) console.log('DSH compatibility OK', ...supported)

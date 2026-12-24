import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
const name = process.argv[2]
if (!/^@[a-z0-9][a-z0-9-]*\/dsh-hippocampus$/.test(name) || name.startsWith('@local/')) throw Error('请指定 npm 作用域，例如 @your-scope/dsh-hippocampus')
const root = mkdtempSync(join(tmpdir(),'hippocampus-pack-'))
const pkg = JSON.parse(readFileSync('package.json','utf8'))
const old = pkg.name
for (const path of ['runtime','models','skills','docs','icon.svg','client.js','cordis.patch.yml']) cpSync(path,join(root,path),{recursive:true})
import {readdirSync} from 'node:fs'
for (const file of readdirSync('.').filter(f=>f.endsWith('.mjs')&&!/\.(test|bench)\.mjs$/.test(f) || /^(README.md|LICENSE)$/.test(f))) cpSync(file,join(root,file))
for(const file of ['client.js','cordis.patch.yml']) {
  const path=join(root,file),source=readFileSync(path,'utf8')
  if (!source.includes(old)) throw Error('插件标识不一致')
  writeFileSync(path,source.replaceAll(old,name))
}
delete pkg.private;delete pkg.scripts;pkg.name=name;pkg.publishConfig={access:'public'}
writeFileSync(join(root,'package.json'),JSON.stringify(pkg,null,2))
execFileSync(process.execPath,[process.env.npm_execpath,'pack','--ignore-scripts','--pack-destination',process.cwd()],{cwd:root,stdio:'inherit'})
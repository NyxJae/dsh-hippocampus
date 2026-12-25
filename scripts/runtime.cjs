const { build } = require('esbuild')
const fs = require('node:fs')
const path = require('node:path')
const base = path.dirname(require.resolve('onnxruntime-node'))
const platforms = { 'win32/x64': 'onnxruntime.dll', 'darwin/arm64': 'libonnxruntime.1.dylib' }
const binding = 'onnxruntime_binding.node'
const external = Object.keys(platforms).map(target => `./${target}/${binding}`)
const native = { name: 'native-cpu', setup(ctx) {
  ctx.onLoad({ filter: /onnxruntime-node.*binding[.]js$/ }, ({ path }) => {
    const source = fs.readFileSync(path, 'utf8')
    const original = 'require(`../bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`)'
    if (!source.includes(original)) throw Error('ONNX Runtime binding loader changed')
    const cases = Object.keys(platforms).map((target, i) => `case '${target}': return require('${external[i]}')`)
    const loader = `(() => { const target = process.platform + '/' + process.arch
      switch (target) { ${cases.join('; ')}; default: throw Error('Unsupported CPU runtime: ' + target) } })()`
    return { contents: source.replace(original, loader) }
  })
} }
async function main() {
  for (const [target, library] of Object.entries(platforms)) {
    const dest = path.join('runtime', target)
    fs.mkdirSync(dest, { recursive: true })
    for (const file of [binding, library]) {
      const source = path.join(base, '../bin/napi-v6', target, file)
      const output = path.join(dest, file)
      // Windows locks native libraries while the host is running.
      if (fs.existsSync(output) && fs.readFileSync(source).equals(fs.readFileSync(output))) continue
      fs.copyFileSync(source, output)
    }
  }
  await build({
    stdin: { contents: `exports.ort=require('onnxruntime-node');exports.Tokenizer=require('@huggingface/tokenizers').Tokenizer`, resolveDir: process.cwd() },
    plugins: [native], external, platform: 'node', bundle: true, format: 'cjs', minify: true,
    outfile: 'runtime/inference.cjs', nodePaths: [process.env.NODE_PATH],
  })
}
main().catch(error => { console.error(error); process.exitCode = 1 })

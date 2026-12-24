const {build}=require('esbuild')
const fs=require('node:fs')
const path=require('node:path')
const base=path.dirname(require.resolve('onnxruntime-node'))
const native={name:'win32-x64',setup(ctx){
  ctx.onLoad({filter:/onnxruntime-node.*binding[.]js$/},({path})=>({
    contents:fs.readFileSync(path,'utf8').replace(/require[(]`[^`]+onnxruntime_binding.node`[)]/, `require('./win32/x64/onnxruntime_binding.node')`)
  }))
}}
build({stdin:{contents:`exports.ort=require('onnxruntime-node');exports.Tokenizer=require('@huggingface/tokenizers').Tokenizer`,resolveDir:process.cwd()},
  plugins:[native],external:['./win32/x64/onnxruntime_binding.node'],platform:'node',bundle:true,format:'cjs',minify:true,
  outfile:'runtime/inference.cjs',nodePaths:[process.env.NODE_PATH]}).catch(e=>{console.error(e);process.exitCode=1})
for(const file of ['onnxruntime_binding.node','onnxruntime.dll']) fs.copyFileSync(path.join(base,'../bin/napi-v6/win32/x64',file),path.join('runtime/win32/x64',file))
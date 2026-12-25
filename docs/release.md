# 维护与打包

同一个包面向 Windows x64 和 macOS arm64。仓库根目录使用本地包名，保留 private 以防误发。安装开发版时直接使用仓库根目录。

## 发布候选

在 Windows x64、Node 24 的仓库根目录执行以下命令。把示例作用域改为拥有发布权限的 npm 作用域。

```powershell
npm test
npm run evaluate
npm run pack:public -- @your-scope/dsh-hippocampus
```

脚本在临时目录同步包名、Cordis 注册项与客户端模块名，再生成公开作用域的 tgz。该命令不发布。不要同时启用不同包名的海马体实例。发布前确认源码授权、作用域、版本、运行文件清单与第三方许可。

## 更新内置模型

模型随仓库及 npm 包一起交付。新版本把权重、词表、来源与许可放到 models/tiny27，按 [评测说明](../eval/README.md) 检查。编码方式改变时更新 tiny.mjs 中的指纹版本。宿主加载新插件后自动检查向量缓存。

## 重建双平台运行库

仅维护者更新运行库时需要。使用独立依赖目录，核对上游文件和许可再打包。

```powershell
$build = Join-Path $env:TEMP "hippocampus-build"
npm install --prefix $build --ignore-scripts --no-audit --no-fund onnxruntime-node@1.31.1 @huggingface/tokenizers@0.3.0 esbuild@0.25.12
$env:NODE_PATH = Join-Path $build "node_modules"
node scripts/runtime.cjs
```

打包器按运行进程的平台和架构选择 Windows x64 或 macOS arm64 CPU 绑定。Mac 需使用原生 ARM64 宿主。同步对应版本的 [ONNX Runtime 声明](https://github.com/microsoft/onnxruntime/blob/v1.31.1/ThirdPartyNotices.txt) 和 Tokenizers 许可。

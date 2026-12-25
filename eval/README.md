# 召回评测

在仓库根目录运行 `npm run evaluate`，用 `node eval/run.mjs --details` 查看每题排名。测试只用临时 SQLite 和虚构数据。每个库有 20 条记忆，cases 和 hold 共用一个库，difficult 测相似规则，extra 为追加问题。qs 的第二项是目标下标，-1 表示无关问题。

| 本地方案 | 首选正确 /72 | 前三命中 /72 | 无关问题有返回 /24 |
|---|---:|---:|---:|
| BM25 | 22 | 29 | 14 |
| 旧版混排（历史基线） | 46 | 48 | 13 |
| Tiny 单路，阈值 0.55 | 45 | 49 | 8 |

Windows x64 本机样例，使用同组题调过阈值。无关问题仍可能返回主题相近的内容。结果用于版本间对照，不代表真实库准确率。

## 换模复测

1. 记录模型来源、版本、许可及修改。保持样本不变。当前模型输入为一维 token ID，输出 512 维归一化向量。不同接口或维度需一并修改 tiny.mjs 和缓存校验。
2. 在隔离副本替换 models/tiny27 的权重与词表，复跑测试和评测。编码规则变化时同步更新 tiny.mjs 的版本盐。检查向量重建、误召、热查询和常驻内存。
3. `python eval/cache_eval.py` 对照原问、加指令和缓存精度。`python eval/truncate.py` 为截断压力测试。需 Python 3.11、numpy、onnxruntime、tokenizers、psutil。
4. 原始权重来源和版本见 [模型说明](../models/tiny27/NOTICE.txt)。在 eval 目录以 torch 2.13.0 CPU 和 onnx 1.17.0 运行 `python compact.py pytorch_model.bin c32b16`，输出 c32b16.onnx。

[实验日志](results.txt) 记录多个候选的独立向量测试。c32b16 表示词表分组 32、线性层分组 16。单模型按标题直接排名，当前快查按实际拼接格式和筛选门槛返回，两个分数适用不同场景。

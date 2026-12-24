from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

root = Path(__file__).resolve().parent.parent / "models" / "tiny27"
tok = Tokenizer.from_file(str(root / "tokenizer.json"))
tok.no_padding()
tok.no_truncation()
options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
session = ort.InferenceSession(str(root / "model.onnx"), options, providers=["CPUExecutionProvider"])

def encode(text):
    ids = tok.encode(text).ids
    if len(ids) > 512:
        raise ValueError("请将文本切分到含特殊词元不超过 512 个词元")
    return session.run(None, {"input_ids": np.asarray(ids, dtype=np.int64)})[0]

if __name__ == "__main__":
    query = encode("误删的东西去哪找")
    docs = np.stack([encode(x) for x in ["回收站保留误删文件", "屏幕亮度自动调节"]])
    print(docs @ query)
    assert query.shape == (512,) and np.argmax(docs @ query) == 0
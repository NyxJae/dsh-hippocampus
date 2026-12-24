import time,os,json,psutil
p=psutil.Process();start=time.perf_counter()
def snap(label):
 m=p.memory_info();print(label,round((time.perf_counter()-start)*1000,2),round(m.rss/1048576,2),round(m.private/1048576,2))
snap("empty")
import numpy as np, onnxruntime as ort, tokenizers
os.chdir(os.path.dirname(__file__))
def ms():return round((time.perf_counter()-start)*1000,2)
imp=ms();snap("imports")
opt=ort.SessionOptions();opt.intra_op_num_threads=2;opt.inter_op_num_threads=1
import sys
mode=sys.argv[1] if len(sys.argv)>1 else "../models/tiny27/model"
s=ort.InferenceSession(mode+".onnx",opt,providers=["CPUExecutionProvider"])
tok=tokenizers.Tokenizer.from_file("../models/tiny27/tokenizer.json");tok.no_padding();tok.no_truncation()
def emb(x):
 a=np.asarray(tok.encode(x).ids,dtype=np.int64);assert 1<=len(a)<=512
 return s.run(None,{"input_ids":a})[0]
tests=json.load(open("extra.json",encoding="utf8"));docs=tests["docs"];qs=tests["qs"][:20]
prefix="以下记录项目沟通背景和进展，供后续查阅。"*32
def ids(x):return tok.encode(x,add_special_tokens=False).ids
def vec(a):return s.run(None,{"input_ids":np.array([tok.token_to_id("[CLS]")]+a+[tok.token_to_id("[SEP]")],np.int64)})[0]
Q=np.stack([emb(x) for x,t in qs]);A=[];B=[]
for i,d in enumerate(docs):
 a=ids(docs[i^1]+"。"+prefix)[:510]+ids(d);assert len(a)>510
 A.append(vec(a[:510]));B.append(vec(a[478:]))
r=Q@np.stack(A).T;z=Q@np.stack(B).T
for k,m in [("cut",r),("split",np.maximum(r,z))]:
 j=np.argsort(-m,1);print(k,(j[:,0]==np.arange(20)).sum(),(j[:,:3]==np.arange(20)[:,None]).any(1).sum())
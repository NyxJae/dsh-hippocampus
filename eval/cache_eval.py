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
def load(f):return json.load(open(f+".json",encoding="utf8"))
sets=[(load("cases")["docs"],load("cases")["qs"]+load("hold")["qs"]),(load("difficult")["docs"],load("difficult")["qs"])]
prefix="为这个句子生成表示以用于检索相关文章："
texts=list(dict.fromkeys(s for docs,qs in sets for s in docs+[v for x,t in qs for v in (x,prefix+x)]))+["测试"*n for n in (32,64,128,255)]
emb(texts[0]);snap("warm")
for docs,qs in sets+[(load("extra")["docs"],load("extra")["qs"])]:
 d=np.stack([emb(x) for x in docs]);raw=np.stack([emb(x) for x,t in qs]);ins=np.stack([emb(prefix+x) for x,t in qs]);y=np.array([t for x,t in qs]);scale=np.max(abs(d),axis=1,keepdims=True)/127
 for label,vec in [("full",d),("half",d.astype(np.float16).astype(np.float32)),("byte",np.rint(d/scale)*scale)]:
  r=raw@vec.T;h=ins@vec.T;idx=np.argsort(-r,1);r1=idx[:,0];r3=idx[:,:3];hits=lambda z:(z==y[:,None]).any(1).sum()
  if label=="full":orig=r3.copy()
  print(mode,len(qs),label,(r1==y).sum(),hits(r3),"top3 changed",np.any(orig!=r3,axis=1).sum(),"prefix",hits(np.argsort(-h,1)[:,:3]),"union",hits(np.c_[r3[:,:2],np.argsort(-h,1)[:,0]]))
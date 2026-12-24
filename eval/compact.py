import sys,hashlib,os
from pathlib import Path
os.chdir(Path(__file__).parent)
sys.path.insert(0,"export_deps")
import numpy as np,torch,onnx
from onnx import helper as H,numpy_helper as N,TensorProto as T
src=Path(sys.argv[1] if len(sys.argv)>1 else "pytorch_model.bin")
assert hashlib.sha256(src.read_bytes()).hexdigest()=="e48d47022258e8dd151eb58e49426a6da07bfded7e7e39c8c1e480c02e628864"
w={k:v.numpy() for k,v in torch.load(src,map_location="cpu",weights_only=True).items()}
def quant(g):
 scale=np.maximum(abs(g).max(-1)/7,1e-10)
 for _ in range(4):
  q=np.rint(g/scale[...,None]).clip(-7,7);scale=np.maximum((g*q).sum(-1)/np.maximum((q*q).sum(-1),1),1e-10)
 return scale,(np.rint(g/scale[...,None]).clip(-7,7)+8).astype(np.uint8)
def build(mode):
 nodes=[];params={};cache={}
 def par(k,v):
  if k not in params:params[k]=N.from_array(np.asarray(v),k)
  return k
 def op(kind,*args,n=1,**attrs):
  outs=[f"v{len(nodes)}_{i}" for i in range(n)];nodes.append(H.make_node(kind,list(args),outs,**attrs));return outs[0] if n==1 else outs
 def const(x):return par(str(x),np.array(x,dtype=np.float32 if isinstance(x,float) else np.int64))
 def norm(x,k):
  v=op("ReduceMean",op("Mul",x,x),const([-1]),keepdims=1)
  return op("Mul",op("Div",x,op("Sqrt",op("Add",v,const(1e-6)))),par(k,w[k+".weight"]))
 def proj(x,k):
  a=w[k+".weight"];n,d=a.shape;block=int(mode.split("b")[1])
  if k not in params:
   g=a.reshape(n,-1,block);sc,q=quant(g)
   par(k,q[:,:,::2]|(q[:,:,1::2]<<4));par(k+"_s",sc.flatten())
  return op("MatMulNBits",x,k,k+"_s",domain="com.microsoft",K=d,N=n,bits=4,block_size=block)
 width=int(mode[1:3]);g=w["token_embedding.weight"].reshape(-1,512//width,width)
 scale,q=quant(g)
 packed=op("Gather",par("words",q[:,:,::2]|(q[:,:,1::2]<<4)),"input_ids")
 lo=op("BitwiseAnd",packed,par("mask",np.uint8(15)));hi=op("BitShift",packed,par("shift",np.uint8(4)),direction="RIGHT")
 pair=op("Concat",*[op("Unsqueeze",r,const([-1])) for r in (lo,hi)],axis=-1)
 values=op("Sub",op("Cast",op("Reshape",pair,const([-1,512//width,width])),to=T.FLOAT),const(8.0))
 gain=op("Cast",op("Gather",par("gain",scale[...,None].astype(np.float16)),"input_ids"),to=T.FLOAT)
 x=op("Reshape",op("Mul",values,gain),const([-1,512]))
 pos=op("Range",const(0),op("Gather",op("Shape",x),const(0)),const(1))
 z=op("Mul",op("Unsqueeze",op("Cast",pos,to=T.FLOAT),const([1,2])),par("freq",(10000**(-np.arange(64)/64)).astype(np.float32)))
 cos=op("Cos",z);sin=op("Sin",z)
 for i in range(16):
  b=f"layers.{i%4}.";a=b+"self_attn.";f=b+"ffn.";u=norm(x,b+"pre_attn_norm")
  def head(k):
   v=op("Reshape",proj(u,a+k+"_proj"),const([-1,8,64]))
   if k!="v":
    l,r=op("Split",v,n=2,axis=-1,num_outputs=2)
    v=norm(op("Add",op("Mul",v,cos),op("Mul",op("Concat",op("Neg",r),l,axis=-1),sin)),a+k+"_norm")
   return op("Transpose",v,perm=[1,2,0] if k=="k" else [1,0,2])
  p=op("Softmax",op("Mul",op("MatMul",head("q"),head("k")),const(0.125)),axis=-1)
  h=op("Reshape",op("Transpose",op("MatMul",p,head("v")),perm=[1,0,2]),const([-1,512]))
  x=op("Add",x,proj(h,a+"o_proj"));u=norm(x,b+"post_attn_norm")
  x=op("Add",x,proj(op("Mul",op("Gelu",proj(u,f+"gate_proj")),proj(u,f+"up_proj")),f+"down_proj"))
 v=op("ReduceMean",norm(x,"final_norm"),const([0]),keepdims=0)
 out=op("Div",v,op("ReduceL2",v,keepdims=0))
 graph=H.make_graph(nodes,"tiny27",[H.make_tensor_value_info("input_ids",T.INT64,["tokens"])],[H.make_tensor_value_info(out,T.FLOAT,[512])],list(params.values()))
 model=H.make_model(graph,opset_imports=[H.make_opsetid("",20),H.make_opsetid("com.microsoft",1)],ir_version=9)
 onnx.checker.check_model(model);onnx.save(model,mode+".onnx");print(mode,os.stat(mode+".onnx").st_size)
for mode in sys.argv[2:]:build(mode)
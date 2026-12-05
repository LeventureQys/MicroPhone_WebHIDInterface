"""Qwen3 SFT with the full prompt and only supervised positions sent to the LM head."""
import functools
import sys
import torch
from transformers import Qwen3Config, Qwen3ForCausalLM
from common import VOICE

forward=Qwen3ForCausalLM.forward
@functools.wraps(forward)
def suffix_forward(self,*args,**kwargs):
    labels=kwargs.get("labels")
    if labels is not None and not kwargs.get("logits_to_keep",0):
        positions=(labels!=-100).any(dim=0).nonzero()
        if positions.numel():
            # Logits immediately before the first response token predict that token.
            first=max(0,int(positions[0,0])-1)
            kwargs["labels"]=labels[:,first:]
            kwargs["logits_to_keep"]=labels.shape[1]-first
    return forward(self,*args,**kwargs)

def verify():
    torch.manual_seed(137)
    cfg=Qwen3Config(vocab_size=128,hidden_size=32,intermediate_size=64,num_hidden_layers=1,
                    num_attention_heads=4,num_key_value_heads=2,head_dim=8)
    model=Qwen3ForCausalLM(cfg).eval()
    tokens=torch.randint(0,128,(2,22)); labels=tokens.clone()
    labels[0,:15]=-100;labels[1,:18]=-100;labels[1,-1]=-100
    mask=torch.ones_like(tokens);mask[1,-1]=0
    def run(fn):
        model.zero_grad()
        loss=fn(model,input_ids=tokens,labels=labels,attention_mask=mask,use_cache=False).loss
        loss.backward()
        return loss.item(),{n:p.grad.detach().clone() for n,p in model.named_parameters()}
    expected,old=run(forward);actual,new=run(suffix_forward)
    assert abs(expected-actual)<1e-5
    for n,value in old.items():
        torch.testing.assert_close(value,new[n],rtol=1e-5,atol=1e-6,msg=n)
    print(f"Full/suffix loss check {expected:.8f}, {actual:.8f}; all parameter gradients agree.",flush=True)

if __name__=="__main__":
    verify()
    if "--verify" not in sys.argv:
        Qwen3ForCausalLM.forward=suffix_forward
        sys.path.insert(0,str(VOICE/"train"))
        import qlora
        sys.exit(qlora.main())

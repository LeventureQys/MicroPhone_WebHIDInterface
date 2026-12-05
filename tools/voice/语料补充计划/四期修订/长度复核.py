"""按正式训练器模板核对完整输入及监督答案长度。封存输入不参与选型。"""
import json
import os
from pathlib import Path
import sys
from collections import Counter
from functools import lru_cache
from itertools import batched
from 生成 import VOICE, WHITE, lines, hashfile
sys.path.insert(0,str(VOICE/"train"))
from qlora import compact_plan, CHAT_TEMPLATE_KWARGS
from llm import full_snapshot_line
os.environ.setdefault("RAYON_NUM_THREADS","4")
from transformers import AutoTokenizer

def measure(dest):
    model=VOICE/"models/base-hf/Qwen3-1.7B"
    tok=AutoTokenizer.from_pretrained(str(model),local_files_only=True)
    file=VOICE/"prompts/system.zh.txt"
    system=file.read_text(encoding="utf8"); marker="__CASE_CONTENT__"
    def render(user):
        return tok.apply_chat_template([{"role":"system","content":system},{"role":"user","content":user}],
                tokenize=False,add_generation_prompt=True,**CHAT_TEMPLATE_KWARGS)
    head,tail=render(marker).split(marker)
    fixed,boundary,variable=head.rpartition("<|im_start|>")
    assert boundary
    base_ids=tok.encode(fixed,add_special_tokens=False)
    @lru_cache(maxsize=30000)
    def answer_len(s):
        return len(tok.encode(s+tok.eos_token,add_special_tokens=False))
    stats={}
    for split in ["train","holdout"]:
        maximum=0;long_answer=Counter();clipped=Counter(); histogram=Counter(); n=0
        for rows in batched(lines(dest/f"sft/{split}.jsonl"),128):
            users=[full_snapshot_line(r["state"],WHITE.param_ids,r["text"])+"\n"+r["text"] for r in rows]
            text=[boundary+variable+u+tail for u in users]
            lengths=tok(text,add_special_tokens=False,return_length=True)["length"]
            if n%8192==0:
                assert render(users[0])==fixed+text[0]
                assert base_ids+tok.encode(text[0],add_special_tokens=False)==tok.encode(render(users[0]),add_special_tokens=False)
            for row,dynamic in zip(rows,lengths):
                answer=answer_len(compact_plan(row["plan"])); total=len(base_ids)+dynamic+answer
                maximum=max(maximum,total); histogram[answer]+=1
                if total>3072: clipped[row["family"]]+=1
                if answer>128: long_answer[row["family"]]+=1
                n+=1
        stats[split]=dict(rows=n,maxFullSequence=maximum,over3072=dict(clipped),maxAnswerIncludingEOS=max(histogram),over128=dict(long_answer))
    result=dict(stats=stats,prodPromptSHA256=hashfile(file),tokenizerSHA256=hashfile(model/"tokenizer.json"))
    (dest/"长度复核.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    print(json.dumps(result,ensure_ascii=False))

if __name__=="__main__":
    measure(Path(sys.argv[1]))

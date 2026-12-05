"""Offline diagnostic. Score model choices through the same M001 canonicalizer."""
import argparse
from collections import Counter
import json
from pathlib import Path
import sys
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
VOICE = HERE.parents[3]
M4 = VOICE / "train/out/m001-listening-m4"
sys.path.insert(0, str(M4))
import inference
sys.path.insert(0, str(M4))
from common import batch, body, digest, factory, no, ok, read, stable, tune, write
from llm import _content_of, _stats_from
from normalize import normalize
from score import judge

MODELS = {"stock17": VOICE/"models/llm/Qwen3-1.7B-Q4_K_M.gguf",
          "m4": inference.getmodel("M4"), "stock8": VOICE/"models/teacher/Qwen3-8B-Q4_K_M.gguf"}
FIELDS = ["字头靠前", "减持续底声", "加厚", "稳定强弱"]
SYSTEM = """你负责读懂麦克风用户的话。针对整句话逐项判断四个听感目标，可以同时选择多个。字头靠前指提升人声存在感或咬字轮廓。减持续底声针对说话时仍在的环境噪声。加厚指增加声音的厚实感。稳定强弱指缩小说话忽大忽小的差别。结合上下文区分抱怨、想要的效果、已经满意和明确要保留的部分。只选择用户希望改善的目标，明确要保留或没有依据的目标填 false。用户只咨询或不许执行时选不执行。无法判定时选需澄清。按 JSON 结构作答。"""
SCHEMA = {"type":"object","properties":{"处理":{"type":"string","enum":["执行","不执行","需澄清"]},
          **{k:{"type":"boolean"} for k in FIELDS}},
          "required":["处理",*FIELDS],"additionalProperties":False}

def dataset():
    cases=[]
    for r in read(M4/"pairs-final.jsonl"):
        _,index,family,_=r["id"].split("-")
        if int(index) in (1,2,5,6) and family in ("A","C"):
            cases.append({"id":r["id"],"group":"existing","text":r["text"],"state":r["state"],"goal":r["goal"]})
    fresh=[
        ("clear_noise","空调在我开口时还在响，想把底下那层嗡声收一收，也让解说的字头更靠前。",0),
        ("noise","空调在我开口时还在响，想把底下那层嗡声收一收。现在咬字挺好了，这部分留着。",0),
        ("clear_noise","两个问题得一起处理：讲解像隔着布，边说话还能听到桌下电脑的长鸣。请让人声突出、把长鸣轻压一点。",0),
        ("clear","讲解像隔着布，想让人声突出一点。桌下电脑已经关了，请保留降噪。",0),
        ("body_comp","旁白薄薄的，而且头一句和后一句音量差得多。加些厚度，也让强弱匀一点，高音留住。",0),
        ("body","旁白薄薄的，头一句和后一句的音量差我想留着。帮我加些厚度，高音也留住。",0),
        ("body_comp","这段有声书，声线再厚实些就好，轻声的字和突然大声的字也请稳一稳，顶部亮度别碰。",1),
        ("body","这段有声书，声线再厚实些就好，强弱起伏是我故意演的，顶部亮度也别碰。",1),
        ("noise","咬字轮廓不用修。说话的时候机箱那个嘶嘶声还在，帮我压轻点。",0),
        ("clear","我坐的是隔音间，就想让台词的辅音轮廓再出来一点。",0),
        ("consult","先不要写，想问一下人声靠前和压背景嗡声可以一起做吗？",0),
        ("consult","帮我讲讲加厚和稳住忽大忽小分别是什么意思，这次保持原设置。",1)]
    for index,(task,text,enabled) in enumerate(fresh,1):
        cases.append(dict(id=f"new-{index:02}",group="new",text=text,state={**factory(),"comp.Enable":enabled},goal={"task":task}))
    for i in (5,6,7,8):
        r=next(x for x in cases if x["id"]==f"new-{i:02}")
        cases.append(dict(r,id="flip-"+str(i),group="state_flip",state={**r["state"],"comp.Enable":1-r["state"]["comp.Enable"]}))
    return cases

def compile_goals(labels,state):
    if labels["处理"]!="执行":
        if any(labels[k] for k in FIELDS):return None
        return no() if labels["处理"]=="不执行" else dict(v=1,status="clarify",ops=[],say="",question="希望调哪种听感？",confidence=1)
    ops=[]
    if labels["减持续底声"]: ops.append(tune("noiseFloor","less"))
    if labels["字头靠前"]: ops.append(tune("clarity"))
    if labels["稳定强弱"]: ops.extend(stable(state["comp.Enable"]))
    if labels["加厚"]: ops.append(body())
    return ok(ops,"按目标轻调") if 0<len(ops)<=4 else None

def demonstrations():
    samples=[
        ("演播室的讲稿靠后，空调还低低响着，两个地方都烦。","执行",[0,1]),
        ("楼道的电流声一直串进来，人声现在挺好。","执行",[1]),
        ("唇齿听起来太远，背景没什么可修的。","执行",[0]),
        ("故事里的主角太轻薄，还时而大喊时而含混，高音给我留着。","执行",[2,3]),
        ("声音太纸片了，但重读和轻读之间那个差别我喜欢。","执行",[2]),
        ("举例说如果又薄又吵一般怎么做？我只是学习。","不执行",[]),
        ("我嫌这声音怪，说不上来哪里怪。","需澄清",[])]
    messages=[]
    for text,decision,indices in samples:
        label={"处理":decision,**{k:i in indices for i,k in enumerate(FIELDS)}}
        messages.extend([{"role":"user","content":text},{"role":"assistant","content":json.dumps(label,ensure_ascii=False,separators=(",",":"))}])
    return messages

def run(name,modes=("full","goals"),suffix=""):
    cases=read(HERE/"cases.jsonl")
    model=MODELS[name]
    predictions=[]
    with patch.object(inference,"getmodel",return_value=model),inference.server(name) as client:
        for mode in modes:
            for row in cases:
                text=normalize(row["text"])
                output=None
                if mode=="full":
                    plan=client.plan(text,row["state"])
                    stats=client.last_stats
                else:
                    request=client.build_request(text,row["state"])
                    request["messages"][0]["content"]=SYSTEM
                    if mode=="goals_7shot":
                        request["messages"][1:1]=demonstrations()
                    request["response_format"]["json_schema"]={"name":"goals","strict":True,"schema":SCHEMA}
                    raw,_=client._post_chat(request,client.timeout_s)
                    stats=_stats_from(raw)
                    try: output=json.loads(_content_of(raw) or "")
                    except ValueError: pass
                    plan=compile_goals(output,row["state"]) if output and stats.finish_reason!="length" else None
                predictions.append(dict(id=row["id"],group=row["group"],mode=mode,goal=row["goal"],text=text,
                                        state=row["state"],plan=plan,labels=output,tokens=stats.predicted_n,finish=stats.finish_reason))
            print(name,mode,"finished",flush=True)
    valid=[dict(id=p["mode"]+"-"+p["id"],text=p["text"],state=p["state"],plan=p["plan"]) for p in predictions if p["plan"]]
    results={r["id"]:r for r in batch("eval-plan.mjs",valid)}
    for p in predictions:
        r=results.get(p["mode"]+"-"+p["id"])
        passed,reasons,extra=judge(p,p,r,None)
        p.update(passed=passed,reasons=reasons,extra=extra,delta=r["delta"] if r else None)
    write(HERE/(name+suffix+".jsonl"),predictions)
    print(name,Counter((p["mode"],p["group"],p["passed"]) for p in predictions),flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("models",nargs="*",choices=list(MODELS))
    args=parser.parse_args()
    cases=dataset()
    file=HERE/"cases.jsonl"
    if file.exists(): assert read(file)==cases
    else: write(file,cases)
    print("Cases SHA256",digest(file),flush=True)
    for name in args.models: run(name)

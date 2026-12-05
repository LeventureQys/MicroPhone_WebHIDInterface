"""在 v1 原话和原快照上回放旧反例。已公开的反例单独留作回归，不计入训练或盲测。"""
from itertools import batched
from pathlib import Path
import json
import re
import subprocess
import sys
from 生成 import ROOT, V1, REPO, NODE, lines, dump, normalize
from 设计 import setop, plan

def run(dest):
    folder=dest/"review"
    counts={"checked":0,"oldWrongOrZero":0,"curveFixed":0,"clarifyProtectedTarget":0,"needsBandChoice":0,"unresolved":0}
    limits=json.loads((ROOT.parents[1]/"contract/eq-preservation.json").read_text(encoding="utf8"))
    rows=(r for p in sorted((V1/"review/train").glob("D-*.jsonl")) for r in lines(p) if r["family"]=="D-指定点窄频")
    with subprocess.Popen([str(NODE),"--no-warnings","--import","./tools/voice/register-loader.mjs",str(ROOT/"验算.mjs")],cwd=REPO,
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding="utf8") as proc, (folder/"旧窄峰逐题回归.jsonl").open("w",encoding="utf8",newline="\n") as out:
        def replay(batch):
            proc.stdin.write(dump(batch)+"\n");proc.stdin.flush()
            return json.loads(proc.stdout.readline())
        try:
            for group in batched(rows,100):
                baseline=[]
                for r in group:
                    hz,q,move=r["plan"]["ops"]
                    ref=dict(curve=[hz["value"],1 if move["direction"]=="more" else -1],exact={hz["param"]:hz["value"],q["param"]:q["value"]})
                    baseline.append(dict(text=r["text"],normalized=normalize(r["text"]),state=r["state"],plan=r["plan"],protect=r["protect"],reference=ref))
                for r,case,old in zip(group,baseline,replay(baseline)):
                    counts["checked"]+=1
                    hz,sign=case["reference"]["curve"]
                    center=dict(old["curve"])[hz]
                    if center*sign>=0.05:continue
                    counts["oldWrongOrZero"]+=1
                    freq,q,action=r["plan"]["ops"];band=action["band"]
                    # Other flat PEAK bands are eligible only when the speaker did not name a band.
                    candidates=[band]
                    if not re.search(r"第\s*[1-7一二三四五六七]\s*段",r["text"]):
                        candidates.extend(n for n in range(3,8) if n!=band and r["state"][f"eq.band{n}.type"]==0 and r["state"][f"eq.band{n}.gain"]==0)
                    variants=[]
                    for n in candidates:
                        base=f"eq.band{n}."
                        for strength in ["slight","medium","strong"]:
                            if ("low" in r["protect"] and n in (3,4)) or ("high" in r["protect"] and n in (6,7)): continue
                            exact={base+"freq":hz,base+"q":q["value"]}
                            ops=[setop(k,v) for k,v in exact.items()]+[{**action,"band":n,"strength":strength}]
                            variants.append({**case,"plan":plan(ops,"轻修目标窄带"),"reference":dict(curve=[hz,sign],exact=exact,only=[*exact,base+"gain"])})
                    choice=None
                    if variants:
                        for v,result in zip(variants,replay(variants)):
                            if not result["issues"]:
                                choice=dict(plan=v["plan"],result=result);break
                    kind="curveFixed" if choice else "unresolved"
                    conflicts=("high" in r["protect"] and hz>=limits["highMinHz"]) or ("low" in r["protect"] and hz<=limits["lowMaxHz"])
                    named=re.search(r"第\s*[1-7一二三四五六七]\s*段",r["text"])
                    if not choice and (conflicts or named):
                        if conflicts:
                            kind="clarifyProtectedTarget"
                            question=f"{hz}Hz在保护区内，允许轻修吗？"
                        else:
                            kind="needsBandChoice"
                            question="挪指定段会动邻频，可以换空闲段吗？"
                        ask=plan(status="clarify",question=question)
                        result=replay([{**case,"plan":ask,"reference":dict(noWrite=True,status="clarify")}])[0]
                        if result["issues"]:raise RuntimeError((r["id"],result))
                        choice=dict(plan=ask,result=result)
                    counts[kind]+=1
                    out.write(dump(dict(id=r["id"],utterance=r["text"],state=r["state"],old=old,disposition=kind,alternative=choice))+"\n")
        finally: proc.stdin.close()
        if proc.wait():raise RuntimeError("回归执行器异常")
    (folder/"旧窄峰回归汇总.json").write_text(dump(counts),encoding="utf8")
    print(dump(counts))
if __name__=="__main__":
    run(Path(sys.argv[1]).resolve())

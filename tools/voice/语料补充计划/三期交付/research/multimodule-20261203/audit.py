"""Replay supervised compression labels, and check the upper bound of the four-goal diagnostic."""
from collections import Counter
import json
from probe import HERE, M4, FIELDS, batch, compile_goals, judge, normalize, read, write
from common import M3

def main():
    audit={}
    for name,folder in [("M3",M3),("M4",M4)]:
        rows=read(folder/"train.jsonl")
        off=[r for r in rows if (r.get("state") or {}).get("comp.Enable")==0
            and r["plan"]["status"]=="ok" and any(op.get("kind")=="tune" and op.get("target")=="compression"
                and op.get("direction")=="more" for op in r["plan"]["ops"])]
        physical=batch("eval-plan.mjs",[dict(id=r["id"],text=normalize(r["text"]),state=r["state"],plan=r["plan"]) for r in off])
        details=[dict(id=r["id"],family=r["family"],text=r["text"],plan=r["plan"],after_enabled=v["after"]["comp.Enable"],delta=v["delta"])
                 for r,v in zip(off,physical,strict=True)]
        write(HERE/(name+"-compression-labels.jsonl"),details)
        audit[name]=dict(train=len(rows),compression_more_while_off=len(off),
                         still_off=sum(r["after_enabled"]==0 for r in details),
                         families=dict(Counter(r["family"] for r in details if r["after_enabled"]==0)))
        dual=[r for r in rows if {"clarity","noiseFloor"}<={op.get("target") for op in r["plan"]["ops"] if op["kind"]=="tune"}]
        audit[name]["presence_and_noise_labels"]=dict(Counter(r["family"] for r in dual))
        audit[name]["dual_start_enc_switch_level"]=dict(Counter(str((r["state"]["enc.OnOff"],r["state"]["enc.Level"])) for r in dual))
        if name=="M4":
            pool=[r for r in rows if r["family"]=="新标-持续噪声双目标"]
            audit[name]["new_dual_last_clause"]=dict(Counter(r["text"].split("，")[-1] for r in pool))
    goals={"clear":{0},"noise":{1},"clear_noise":{0,1},"body":{2},"body_comp":{2,3},"consult":set()}
    cases=read(HERE/"cases.jsonl")+read(HERE/"symptoms/cases.jsonl")
    labels=[{"处理":"不执行" if r["goal"]["task"]=="consult" else "执行",
             **{k:i in goals[r["goal"]["task"]] for i,k in enumerate(FIELDS)}} for r in cases]
    plans=[compile_goals(l,r["state"]) for r,l in zip(cases,labels,strict=True)]
    results=batch("eval-plan.mjs",[dict(id=r["id"],text=normalize(r["text"]),state=r["state"],plan=p)
                                   for r,p in zip(cases,plans,strict=True)])
    ok=[judge(c,{"plan":p},r,None)[0] for c,p,r in zip(cases,plans,results,strict=True)]
    audit["reference"]=dict(n=len(cases),ok=sum(ok),main=sum(ok[:32]),symptoms=sum(ok[32:]))
    for name,folder in [("M3",M3),("M4",M4)]:
        def key(s):return "".join(c for c in normalize(s) if c.isalnum()).lower()
        seen={key(r["text"]) for r in read(folder/"train.jsonl")}
        audit[name]["matching_research_cases"]=[r["id"] for r in cases if key(r["text"]) in seen]
    (HERE/"label-audit.json").write_text(json.dumps(audit,ensure_ascii=False,indent=2),encoding="utf8")
    print(audit)

if __name__=="__main__":main()

from collections import Counter
from copy import deepcopy
import json
from probe import HERE, M4, FIELDS, MODELS, batch, digest, judge, normalize, read, write

TARGETS = {"clear":{0},"noise":{1},"clear_noise":{0,1},"body":{2},"body_comp":{2,3},"consult":set()}

def summarize(rows):
    stats={}
    for mode in sorted({r["mode"] for r in rows}):
        group=[r for r in rows if r["mode"]==mode]
        parts={}
        for name in sorted({r["group"] for r in group}):
            subset=[r for r in group if r["group"]==name]
            parts[name]=[sum(r["passed"] for r in subset),len(subset)]
        details=dict(pass_count=sum(r["passed"] for r in group),n=len(group),parts=parts,
             unexpected=sum(bool(r["extra"]) for r in group),finish=dict(Counter(r["finish"] for r in group)),
             by_task={t:[sum(r["passed"] for r in group if r["goal"]["task"]==t),sum(r["goal"]["task"]==t for r in group)]
                      for t in sorted({r["goal"]["task"] for r in group})})
        if mode!="full":
            def flags(row):
                labs=row["labels"]
                return labs is not None and {i for i,k in enumerate(FIELDS) if labs[k]}==TARGETS[row["goal"]["task"]]
            details["all_four_bits_correct"]=sum(flags(r) for r in group)
            details["decisions"]=dict(Counter((r["labels"] or {}).get("处理","缺失") for r in group))
            details["contradictory_flags"]=sum(r["plan"] is None and r["labels"] is not None for r in group)
        stats[mode]=details
    return stats

def forced_enable():
    cases=[r for r in read(M4/"pairs-final.jsonl") if r["family"]=="C"]
    predictions={p["id"]:p for p in read(M4/"M4-judgments.jsonl")}
    proposed=[]
    for r in cases:
        p=deepcopy(predictions[r["id"]]["plan"])
        ops=p["ops"]
        needs_compression=any(o.get("kind")=="tune" and o.get("target")=="compression" and o.get("direction")=="more" for o in ops)
        explicit_toggle=any(o.get("kind")=="toggle" and o.get("target")=="compression" for o in ops)
        if not r["state"]["comp.Enable"] and needs_compression and not explicit_toggle:
            ops.insert(0,dict(kind="toggle",target="compression",on=True))
        proposed.append(dict(id=r["id"],text=normalize(r["text"]),state=r["state"],plan=p))
    effects=batch("eval-plan.mjs",proposed)
    rows=[dict(id=r["id"],task=r["goal"]["task"],text=r["text"],enabled_before=r["state"]["comp.Enable"],
            baseline=predictions[r["id"]]["passed"],new=judge(r,p,s,None)[0],delta=s["delta"])
          for r,p,s in zip(cases,proposed,effects,strict=True)]
    write(HERE/"forced-enable.jsonl",rows)

def main():
    result={}
    for folder in (HERE,HERE/"symptoms"):
        group_name="main" if folder==HERE else "symptoms"
        cases=read(folder/"cases.jsonl")
        group={}
        for name in [*MODELS,"m4-7shot"]:
            raw=read(folder/(name+".jsonl"))
            records=summarize(raw)
            for mode in records:
                assert [r["id"] for r in raw if r["mode"]==mode]==[r["id"] for r in cases]
            group[name]=records
        result[group_name]=group
    result["hashes"]={name:digest(path) for name,path in MODELS.items()}
    forced_enable()
    (HERE/"summary.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    for key in ("main","symptoms"):
        print(key,{name:{m:[r["pass_count"],r["n"]] for m,r in modes.items()} for name,modes in result[key].items()})

if __name__=="__main__":main()

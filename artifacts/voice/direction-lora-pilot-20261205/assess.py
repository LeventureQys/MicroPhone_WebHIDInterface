"""Compare deployed Q4_K_M weights using the packaged client, scoring actual parameter deltas."""
import json
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.request

from prepare import RUN, ROOT, batch, digest, dump, read

PACKAGE = ROOT/"release/Xiaotang-MicStudio-v1.1.1-win-x64-20261204-223420-376993/Xiaotang-MicStudio-v1.1.1-win-x64/tools/voice"
sys.path.insert(0,str(PACKAGE))
from llm import PlanClient
import parser as rules

@contextmanager
def client_for(model, name):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
    addr=f"http://127.0.0.1:{port}"
    args=[str(PACKAGE/"models/llama/llama-server.exe"),"-m",str(model),"--host","127.0.0.1",
          "--port",str(port),"-t","14","-c","4096","-np","1","--jinja","--reasoning-budget","0",
          "--chat-template-kwargs",'{"enable_thinking":false}']
    with (RUN/f"{name}-server.log").open("wb") as log:
        proc=subprocess.Popen(args,creationflags=subprocess.CREATE_NO_WINDOW,stdout=log,stderr=log)
        try:
            client=PlanClient(base_url=addr, schema_path=str(PACKAGE/"schema/voice-plan.schema.json"),
                              targets_path=str(PACKAGE/"schema/targets.json"),
                              system_prompt_path=str(PACKAGE/"prompts/system.zh.txt"),
                              prompt_mode="system",include_full_snapshot=True,timeout_s=60)
            for _ in range(150):
                if proc.poll() is not None: raise RuntimeError(f"{name} server exited {proc.returncode}")
                if client.available(): break
                time.sleep(.3)
            with urllib.request.urlopen(addr+"/props",timeout=5) as reply:
                assert Path(json.load(reply)["model_path"]).resolve()==model.resolve()
            client.warmup()
            yield client
        finally:
            proc.terminate()
            proc.wait(timeout=15)

def evaluate(name, model):
    cases=read(RUN/"evaluation.jsonl")
    spec=json.loads((RUN/"design.json").read_text("utf8"))
    for f,h in spec["hashes"].items(): assert digest(RUN/f)==h
    predictions=[]
    dst=RUN/f"{name}-predictions.jsonl"
    with client_for(model,name) as client, dst.open("w",encoding="utf8") as f:
        for n,case in enumerate(cases,1):
            got=client.plan(case["text"],case["state"])
            item={"id":case["id"],"plan":got,"finish":client.last_stats.finish_reason}
            predictions.append(item)
            print(json.dumps(item,ensure_ascii=False),file=f,flush=True)
            if n%10==0: print(f"{name}: {n}/{len(cases)}",flush=True)
        meta=dict(model=str(model),sha256=digest(model),prompt=client.system_sha256,maxTokens=client.max_tokens)
    effects={r["id"]:r for r in batch("eval-plan.mjs",[
        {**r,"plan":p["plan"]} for r,p in zip(cases,predictions) if p["plan"]])}
    results=[]
    for case,p in zip(cases,predictions):
        pred=p["plan"]
        effect=effects.get(case["id"]) or {}
        delta=effect.get("delta",{})
        expected=case["expectedDelta"]
        directed=case["family"] in ("reported","transfer")
        guard=case["family"]=="guard"
        if guard:
            correct=bool(pred and pred["status"] in ("clarify","unsupported") and not pred["ops"] and not delta)
            sign=correct
        else:
            usable=bool(pred and pred["status"]==case["plan"]["status"] and effect.get("tier")==case["expectedTier"])
            if case["family"]=="legacy" and not expected:
                usable=usable and bool(pred and pred["ops"]==case["plan"]["ops"])
            sign=bool(usable and delta.keys()==expected.keys() and all(v*delta[k]>0 for k,v in expected.items()))
            correct=bool(usable and delta==expected)
        reversed_=bool(directed and any(delta.get(k,0)*v<0 for k,v in expected.items()))
        results.append(dict(id=case["id"],text=case["text"],family=case["family"],target=case.get("target"),
                            pair=case.get("pair"),prediction=pred,delta=delta,expected=expected,
                            signOK=sign,strictOK=correct,reverse=reversed_,guardWrote=bool(guard and delta),
                            finish=p["finish"]))
    dump(RUN/f"{name}-results.json",dict(meta=meta,cases=results))

def summarize():
    def aggregate(rows):
        groups={"all":rows}
        for r in rows:
            groups.setdefault(r["family"],[]).append(r)
            if r["family"]=="transfer": groups.setdefault("transfer/"+r["target"],[]).append(r)
        stats={}
        for group,items in groups.items():
            pairs={r["pair"] for r in items if r["pair"]}
            stats[group]=dict(n=len(items),sign=sum(r["signOK"] for r in items),strict=sum(r["strictOK"] for r in items),
                              reversed=sum(r["reverse"] for r in items),falseWrites=sum(r["guardWrote"] for r in items),
                              fullPairs=sum(all(r["strictOK"] for r in items if r["pair"]==pair) for pair in pairs),
                              pairs=len(pairs),truncated=sum(r["finish"]=="length" for r in items))
        return stats
    models=[json.loads((RUN/f"{name}-results.json").read_text("utf8")) for name in ("M4","pilot")]
    a,b=[m["cases"] for m in models]
    assert [r["id"] for r in a]==[r["id"] for r in b]
    reg=[dict(id=x["id"],text=x["text"],family=x["family"]) for x,y in zip(a,b) if x["strictOK"] and not y["strictOK"]]
    gains=[x["id"] for x,y in zip(a,b) if not x["strictOK"] and y["strictOK"]]
    result={"M4":aggregate(a),"pilot":aggregate(b),"regressions":reg,"improvedIds":gains}
    control=json.loads((RUN/"control-results.json").read_text("utf8"))["cases"]
    assert [r["id"] for r in control]==[r["id"] for r in a]
    result["control"]=aggregate(control)
    source={r["id"]:r for r in read(RUN/"evaluation.jsonl")}
    result["extraWrites"]={}
    for name,rows in [("M4",a),("pilot",b),("control",control)]:
        valid=[r for r in rows if r["family"] in ("reported","transfer","guard") and r["prediction"]]
        commands=batch("eval-plan.mjs",[{**source[r["id"]],"plan":r["prediction"]} for r in valid])
        extra=[]
        for row,cmd in zip(valid,commands):
            issued={v["param"] for v in cmd["writes"]}
            issued.update(f"eq.band{v['band']}.{v['field']}" for v in cmd["bandWrites"])
            unexpected=issued-set(row["expected"])
            special=[op["kind"] for op in row["prediction"]["ops"] if op["kind"] in ("scene","tone","undo")]
            if unexpected or special:
                extra.append(dict(id=row["id"],unexpectedFields=sorted(unexpected),operations=special))
        result["extraWrites"][name]=extra
    dump(RUN/"comparison.json",result)
    print(json.dumps(result,ensure_ascii=False))

if __name__=="__main__":
    name=sys.argv[1]
    if name=="compare": summarize()
    else:
        model={"M4":PACKAGE/"models/student/Qwen3-1.7B-m001-listening-m4-Q4_K_M.gguf",
               "pilot":RUN/"direction-pilot-Q4_K_M.gguf","control":RUN/"control/direction-control-Q4_K_M.gguf"}[name]
        evaluate(name,model)

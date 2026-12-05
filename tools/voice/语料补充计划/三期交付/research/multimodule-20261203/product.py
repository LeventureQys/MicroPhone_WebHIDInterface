"""Check the eight symptom-only cases through normal text routing and a virtual M001."""
from contextlib import redirect_stdout
import os
import sys
from probe import *
from common import NODE
from summarize import TARGETS
sys.path.insert(0,str(VOICE/"eval"))
from tuning import evaluate_pipeline

def main():
    folder=HERE/"symptoms"
    cases=read(folder/"cases.jsonl")
    requests=[]
    for row in cases:
        truth=TARGETS[row["goal"]["task"]]
        labels={"处理":"执行",**{k:i in truth for i,k in enumerate(FIELDS)}}
        requests.append(dict(id=row["id"],text=normalize(row["text"]),state=row["state"],plan=compile_goals(labels,row["state"])))
    refs=batch("eval-plan.mjs",requests)
    fixtures=[dict(id=r["id"],text=r["text"],state=r["state"],expectedState=s["after"],outcome="applied")
              for r,s in zip(cases,refs,strict=True)]
    path=folder/"device-cases.jsonl"
    write(path,fixtures)
    log_file=folder/"device.log"
    os.environ["NODE_EXE"]=str(NODE)
    with inference.server("M4") as client, log_file.open("w",encoding="utf8") as stream,redirect_stdout(stream):
        readbacks=evaluate_pipeline(client,path)
    turns=[json.loads(s) for s in log_file.read_text(encoding="utf8").splitlines() if s.startswith("{") and '"norm_text"' in s]
    out=[]
    for row,reference,result,turn in zip(cases,fixtures,readbacks,turns,strict=True):
        assert row["id"]==reference["id"]==result["id"] and row["text"]==turn["text"]
        after=dict(reference["expectedState"])
        for k,(expected,observed) in result["differences"].items():
            assert after[k]==expected
            after[k]=observed
        delta={k:round(v-row["state"][k],6) for k,v in after.items() if v!=row["state"][k]}
        effect=dict(after=after,delta=delta,outcome=result["actual"],danger=turn["command"].get("danger",[]))
        success,reason,extra=judge(row,turn,effect,None)
        out.append(dict(id=row["id"],text=row["text"],route=turn["route"],plan=turn["plan"],expected=row["goal"],
                        passed=success,reason=reason,extra=extra,delta=delta,exact=result["exact"]))
    write(folder/"device.jsonl",out)
    print(Counter((r["route"],r["passed"]) for r in out))

if __name__=="__main__":main()

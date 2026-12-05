"""把固定的训练抽样投影为不含包号、动作及评分的语义审校包。"""
import hashlib
import json
import sys
from pathlib import Path
from 生成 import dump, hashfile, lines

def prepare(dest):
    review=dest/"review"
    sample=review/"待独立审校.jsonl"
    manifest=json.loads((dest/"manifest.json").read_text(encoding="utf8"))
    if hashfile(sample)!=manifest["files"]["review/待独立审校.jsonl"]:
        raise ValueError("抽样包与冻结清单不符")
    blind=[]; index={}
    for row in lines(sample):
        token=hashlib.sha256(f"{dest.name}/{row['id']}".encode()).hexdigest()[:24]
        entry={"review_id":token,"utterance":row["raw"],"state":row["state"]}
        history=row["case"].get("history")
        if history:
            entry["previous_turn"]={"utterance":history["utterance"],"before":history["before"],"after":history["after"]}
        blind.append(entry); index[token]=row["id"]
    if len(blind)!=6000 or len(index)!=6000:raise ValueError("审校 ID 或数量异常")
    output=review/"独立盲审输入.jsonl"
    with output.open("w",encoding="utf8",newline="\n") as stream:
        for entry in sorted(blind,key=lambda r:r["review_id"]):stream.write(dump(entry)+"\n")
    (review/"盲审回填索引.json").write_text(dump(index),encoding="utf8")
    print(dump({"rows":len(blind),"sha256":hashfile(output)}))

if __name__=="__main__":
    prepare(Path(sys.argv[1]).resolve())

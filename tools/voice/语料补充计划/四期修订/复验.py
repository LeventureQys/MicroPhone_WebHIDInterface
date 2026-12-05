"""从磁盘复核成品投影，并向评分器提交刻意错误的答案。命令参数为版本目录。"""
import hashlib
import json
import sys
from collections import Counter, defaultdict
from copy import deepcopy
from pathlib import Path
import subprocess
from 生成 import ROOT, REPO, NODE, hashfile, lines, dump, fingerprint, normalize, derive_counts, QUOTAS

def corrupt(row):
    ref=row["case"]; pkg=row["id"][0]; ops=row["plan"]["ops"]
    variant=deepcopy(row["plan"]); action=variant["ops"]
    if len(set(ref.get("modules",[])))>1:
        variant["ops"]=[o for o in action if o["kind"]=="tune"][:1]
        return "漏掉第二模块",variant
    for i,o in enumerate(ops):
        if o["kind"]=="toggle" and ref.get("signed"):
            variant["ops"].pop(i)
            return "漏开旁路模块",variant
    if ref.get("curve"):
        op=next(o for o in action if o["kind"]=="eq")
        op["direction"]="less" if op["direction"]=="more" else "more"
        return "窄频方向颠倒",variant
    if pkg=="D" and "-four-" in row["id"]:
        for i,o in enumerate(ops):
            if row["state"][o["param"]]!=o["value"]:
                variant["ops"].pop(i)
                return "漏掉有差分的四字段之一",variant
    if ref.get("confirm"):
        variant.update(status="unsupported",ops=[])
        return "丢掉确认请求",variant
    if ref.get("undo"):
        variant.update(status="unsupported",ops=[])
        return "丢掉撤销历史",variant
    if ref.get("style") and ref.get("noWrite"):
        variant.update(status="ok",ops=[dict(kind="tune",target="warmth",direction="more",strength="slight")])
        variant.pop("question",None)
        return "歧义或移调时擅自调音",variant
    if row["protect"] and ref.get("signed") and len(action)<4:
        variant["ops"].append(dict(kind="toggle",target="mute",on=True))
        return "夹带静音",variant
    return None

def verify(dest):
    manifest=json.loads((dest/"manifest.json").read_text(encoding="utf8"))
    errors=Counter(); mutation=Counter(); pairs=defaultdict(list); stats={}; seen={}; cores={}; ids=set()
    for name,want in manifest["files"].items():
        if hashfile(dest/name)!=want: errors["文件哈希"]+=1
    files={"train":("sft/train.jsonl","review/train.jsonl"),"dev":("sft/holdout.jsonl","dev/cases.jsonl"),"test":("sealed/test.jsonl","sealed/review.jsonl")}
    with subprocess.Popen([str(NODE) if NODE.exists() else "node","--no-warnings","--import","./tools/voice/register-loader.mjs",str(ROOT/"验算.mjs")],
            cwd=REPO,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding="utf8") as node:
        def replay(batch):
            if not batch:return
            node.stdin.write(dump([r for r,_,_ in batch])+"\n");node.stdin.flush()
            outcomes=json.loads(node.stdout.readline())
            if len(outcomes)!=len(batch): raise RuntimeError("incomplete replay")
            for (_,key,previous),actual in zip(batch,outcomes):
                if key is None:
                    if actual!=previous or actual["issues"]: errors["冻结结果与新重放不一致"]+=1
                else:
                    mutation[key]+=1
                    if not actual["issues"]: errors["放过反例/"+key]+=1
            batch.clear()
        try:
            for split,(data,audit) in files.items():
                index={}; seen[split]=set(); cores[split]=set(); seeds=Counter(); quotas=Counter(); counts=Counter(); batch=[]
                for r in lines(dest/data):
                    rid=r["id"]
                    if rid in ids: errors["重复ID"]+=1
                    ids.add(rid); index[rid]=hashlib.sha256(dump(r).encode()).digest()
                    seen[split].add(fingerprint(r["text"]))
                for r in lines(dest/audit):
                    proj={k:r[k] for k in ("id","plan","state","text","family")}
                    if index.pop(r["id"],None)!=hashlib.sha256(dump(proj).encode()).digest():errors["投影不一致"]+=1
                    if normalize(r["raw"])!=r["text"]:errors["规范化不一致"]+=1
                    cores[split].add(fingerprint(r["core"]))
                    pkg,_,bucket,_=r["id"].split("-")
                    quotas[pkg,bucket]+=1;counts["rows"]+=1;seeds[r["seed"]]+=1
                    if r["pair_id"]:pairs[(split,r["pair_id"])].append((r["text"],r["state"],r["plan"]["ops"],r["result"]["delta"]))
                    row=dict(text=r["raw"],normalized=r["text"],state=r["state"],plan=r["plan"],reference=r["case"],protect=r["protect"])
                    batch.append((row,None,r["result"]))
                    if split=="train":
                        bad=corrupt(r)
                        if bad and mutation[bad[0]]<100:
                            batch.append(({**row,"plan":bad[1]},bad[0],None))
                    if len(batch)>=128:replay(batch)
                replay(batch)
                if index:errors["缺少审校记录"]+=len(index)
                for pkg in QUOTAS:
                    for bucket,want in derive_counts(split,pkg).items():
                        if quotas[pkg,bucket]!=want:errors["子配额"]+=1
                stats[split]={"rows":counts["rows"],"distinctNormalizedText":len(seen[split]),"distinctRecordedSeeds":len(seeds),"maxRowsPerRecordedSeed":max(seeds.values())}
        finally: node.stdin.close()
        if node.wait():errors["执行器退出失败"]+=1
    for (split,_),group in pairs.items():
        if len(group)!=2:errors["配对不完整"]+=1;continue
        a,b=group
        if a[0]==b[0] and sum(a[1][k]!=b[1][k] for k in a[1])!=1:errors["同句配对初态"]+=1
        if a[0]!=b[0] and a[1]!=b[1]:errors["证据配对初态"]+=1
        if a[2:]==b[2:]:errors["配对无实质差分"]+=1
    overlaps={a+"/"+b:len(seen[a]&seen[b]) for a,b in [("train","dev"),("train","test"),("dev","test")]}
    core_overlaps={a+"/"+b:len(cores[a]&cores[b]) for a,b in [("train","dev"),("train","test"),("dev","test")]}
    if any(overlaps.values()):errors["分区重叠"]+=1
    if any(core_overlaps.values()):errors["去掉开场后分区重叠"]+=1
    sample_ids=set()
    shards=Counter()
    for row in lines(dest/"review/待独立审校.jsonl"):
        if row["id"] in sample_ids:errors["抽审重复"]+=1
        shards[row["train_shard"]]+=1;sample_ids.add(row["id"])
    if len(shards)!=120 or set(shards.values())!={50}:errors["抽审分片配额"]+=1
    if len(mutation)<8: errors["破坏测试未全覆盖"]+=1
    result=dict(verifiedVersion=dest.name,stats=stats,overlap=overlaps,coreOverlap=core_overlaps,sampleShards=len(shards),sampleRows=len(sample_ids),mutationCounts=dict(mutation),errors=dict(errors),machinePass=not errors)
    report=dest/"复验结果.json"
    report.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    print(dump(result))
    return not errors
if __name__=="__main__":
    sys.exit(0 if verify(Path(sys.argv[1]).resolve()) else 1)

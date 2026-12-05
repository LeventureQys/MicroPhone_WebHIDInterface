"""从仓库根目录运行。校验完成后以内容哈希发布；已冻结版本可重跑且不会被覆盖。"""
import hashlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from contextlib import ExitStack
from functools import lru_cache
from pathlib import Path

from 设计 import ROOT, VOICE, V1, QUOTAS, SPECS, REFERENCE, design
sys.path.insert(0,str(VOICE))
from normalize import normalize
from llm import schema_errors, validate_plan, load_whitelist

REPO = VOICE.parents[1]
NODE = Path.home()/".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
SCHEMA = json.loads((VOICE/"schema/voice-plan.schema.json").read_text(encoding="utf8"))
WHITE = load_whitelist(VOICE/"schema/targets.json")
REV = "phase4-r2"
PURE_BLOCK = re.compile(r"\d|降噪|压缩|防爆音|噪声门|门控|限幅|均衡|增益|阈值|频段|分贝|赫兹|毫秒|档位|预设|配方|滤波|提高|提升|降低|加大|减小|调高|调低")
def dump(v):
    return json.dumps(v,ensure_ascii=False,separators=(",",":"),sort_keys=True)
def lines(path):
    with path.open(encoding="utf8") as f:
        for line in f:
            yield json.loads(line)
def hashfile(p):
    h=hashlib.sha256()
    with p.open("rb") as f:
        for block in iter(lambda:f.read(1<<20),b""): h.update(block)
    return h.hexdigest()
def fingerprint(t):
    value=re.sub(r"[^\w.+\-]","",normalize(t))
    return hashlib.blake2b(value.encode(),digest_size=16).digest()
@lru_cache(maxsize=30000)
def valid_plan(serialized):
    value=json.loads(serialized)
    clean,_=validate_plan(value,whitelist=WHITE)
    return not schema_errors(value,SCHEMA) and clean==value

def from_previous():
    pool=defaultdict(list)
    for r in lines(V1/"sft/train.jsonl"):
        pkg=r["id"][0]; ops=r["plan"]["ops"]; text=r["text"]
        if not ops: continue
        if "-R" in r["id"] and pkg in "ABC" and len(ops)==1 and ops[0]["kind"]=="tune":
            key=ops[0]["target"]+"."+ops[0]["direction"]
            simple={
                ("A","clarity.more"):("voice",r"人声.{0,4}靠后|字不太立|字清楚一点|太远太糊"),
                ("A","clarity.less"):("voice",r"人声往后|不要那么贴脸|人声稍微让开"),
                ("A","noiseFloor.less"):("noise",r"底噪.{0,3}(重|大|小一点)|风扇.{0,4}(响|盖)"),
                ("B","warmth.more"):("body",r"再厚一些|把厚度加上来|声音太薄|要的是有肉感"),
                ("B","warmth.less"):("body",r"这么厚没法听|厚过头|声音薄一档|瘦一点"),
                ("B","compression.more"):("dyn",r"忽大忽小|音量差太多|一会儿大一会儿小"),
                ("C","gate.less"):("pauses",r"尾音被切|吞字|句尾经常断掉|句尾气口总被切"),
                ("C","limiter.more"):("peak",r"笑声容易破|破音|音量.{0,3}顶爆"),
            }.get((pkg,key))
            if not simple or not re.search(simple[1],text) or re.search("别|不要|不动|保留|保持|不用|只准|只接受",text): continue
            mod,field,sign,_=REFERENCE[key]
            ref=dict(modules=[mod],signed={field:sign})
            pool[pkg,simple[0]].append(dict(text=text,state=r["state"],plan=r["plan"],evidence=[text],protect=[],scenario="原训练语料",reference=ref,parent_id=r["id"]))
            continue
        if pkg not in ("D","F") or not ops: continue
        # Four exact fields and old single-field edits can be judged against the explicit request.
        if r["family"]=="D-点名同段四字段" and len(ops)==4 and all(o["kind"]=="set" for o in ops):
            bucket="four"
        elif "-R" in r["id"] and len(ops)==1 and ops[0]["kind"] in ("set","offset") and "param" in ops[0]:
            bucket="single"
        else: continue
        if pkg=="F" and (ops[0]["param"].startswith(("mic.","hp.","rgb.","eq.")) or ops[0]["param"].endswith((".OnOff",".Enable"))): continue
        exact={}
        for o in ops:
            k=o["param"]
            v=o["value"]+(r["state"][k] if o["kind"]=="offset" else 0)
            if not SPECS[k]["min"]<=v<=SPECS[k]["max"]: break
            exact[k]=round(v,7)
        if len(exact)!=len(ops): continue
        row=dict(text=text,state=r["state"],plan=r["plan"],evidence=[text],protect=[],scenario="原训练语料",
                 reference=dict(exact=exact,only=list(exact)),parent_id=r["id"])
        pool[pkg,bucket].append(row)
    for rows in pool.values(): rows.reverse()
    return pool

def historical():
    held=set(); train=set(); files={}
    for folder in [ROOT.parent/k for k in ("全量交付","二期交付","三期交付","四期交付")]+[VOICE/"train/out/m001-listening-m4"]:
        for name in ("sft/train.jsonl","sft/holdout.jsonl","sealed/test.jsonl","sft/train-b-symptom.jsonl","train.jsonl","holdout.jsonl"):
            file=folder/name
            if not file.exists(): continue
            dest=held if ("holdout" in name or "sealed" in name) else train
            for r in lines(file):
                if r.get("text"): dest.add(fingerprint(r["text"]))
            files[str(file.relative_to(REPO))]=hashfile(file)
    return train,held,files

def derive_counts(split,pkg):
    # Exact Hamilton allocation also handles the non-integral 1/50 and 3/100 cells.
    divisor={"train":100,"dev":2,"test":3}[split]
    raw={k:n*divisor for k,n in QUOTAS[pkg].items()}
    result={k:v//100 for k,v in raw.items()}
    for k in sorted(raw,key=lambda k:-(raw[k]%100))[:sum(raw.values())//100-sum(result.values())]: result[k]+=1
    return result

def generate(work,probe=False):
    train_history,held_history,parents=historical()
    original=from_previous()
    seeds=Counter()
    text_sets={k:set() for k in ("train","dev","test")}
    core_sets={k:set() for k in text_sets}
    counts=defaultdict(Counter); buckets=Counter(); reject=Counter(); preserved=Counter()
    published={}; failures=[]; migration={}
    total_train=[]
    node_cmd=[str(NODE) if NODE.exists() else "node","--no-warnings","--import","./tools/voice/register-loader.mjs",str(ROOT/"验算.mjs")]
    with ExitStack() as ctx:
        proc=ctx.enter_context(subprocess.Popen(node_cmd,cwd=REPO,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding="utf8"))
        # Ensure the pipe closes on exceptions, before Popen.__exit__ waits for Node.
        ctx.callback(proc.stdin.close)
        def replay(rows):
            proc.stdin.write(dump(rows)+"\n"); proc.stdin.flush()
            return json.loads(proc.stdout.readline())
        def writer(rel):
            target=work/rel; target.parent.mkdir(parents=True,exist_ok=True)
            return ctx.enter_context(target.open("w",encoding="utf8",newline="\n"))
        files={s:writer(n) for s,n in {"dev":"sft/holdout.jsonl","test":"sealed/test.jsonl"}.items()}
        audits={s:writer(n) for s,n in {"train":"review/train.jsonl","dev":"dev/cases.jsonl","test":"sealed/review.jsonl"}.items()}
        for split in ("dev","test","train"):
            observed=text_sets[split]
            elsewhere=set().union(*(values for s,values in text_sets.items() if s!=split))
            other_cores=set().union(*(values for s,values in core_sets.items() if s!=split))
            forbid_history=held_history if split=="train" else train_history|held_history
            for pkg in QUOTAS:
                for bucket,want in derive_counts(split,pkg).items():
                    if probe: want=min(want,8)
                    rng=random.Random(f"{REV}/{split}/{pkg}/{bucket}")
                    ordinal=tries=0; skipped=Counter()
                    pool=original[pkg,bucket] if split=="train" else []
                    while ordinal<want:
                        groups=[]; batch=[]
                        for _ in range(min(160,want-ordinal)):
                            rows=([pool.pop()] if pool else design(pkg,bucket,split,rng,paired=split!="train" or rng.random()<0.06))
                            if len(rows)>want-ordinal: rows=rows[:1]
                            for row in rows:
                                row["normalized"]=normalize(row["text"])
                                raw=row["text"]
                                status="ok"
                                if (pkg=="E" and bucket=="ambiguous") or (pkg=="D" and bucket=="broad" and any(w in raw for w in ("别猜","说不出","没找到频率","没扫出位置"))) or "先问我" in raw: status="clarify"
                                elif (pkg,bucket) in [("E","boundary"),("F","consult")] or "这一轮不用调" in raw: status="unsupported"
                                row["reference"]["status"]=status
                            groups.append((len(batch),rows)); batch.extend(rows)
                        results=replay(batch)
                        for start,rows in groups:
                            if len(rows)>want-ordinal: continue
                            hits=results[start:start+len(rows)]
                            tries+=1
                            problems=[i for hit in hits for i in hit["issues"]]
                            for row in rows:
                                if not valid_plan(dump(row["plan"])): problems.append("schema")
                                if len(row["state"])!=72: problems.append("state")
                            hashes=[fingerprint(row["text"]) for row in rows]
                            cores=[fingerprint(row.get("core",row["text"])) for row in rows]
                            if any(c in other_cores for c in cores):problems.append("shared-core")
                            if any(h in forbid_history and "parent_id" not in row for h,row in zip(hashes,rows)): problems.append("historical")
                            if any(h in held_history for h in hashes) or any(h in elsewhere or h in observed for h in hashes): problems.append("duplicate")
                            is_pair=len(rows)==2
                            if is_pair:
                                a,b=rows; va,vb=hits
                                if a["state"]!=b["state"]:
                                    if hashes[0]!=hashes[1] or sum(a["state"][k]!=b["state"][k] for k in a["state"])!=1: problems.append("pair-state")
                                elif hashes[0]==hashes[1]: problems.append("pair-evidence")
                                if a["plan"]["ops"]==b["plan"]["ops"] and va["delta"]==vb["delta"]: problems.append("pair-no-effect")
                            keys=[dump([row["scenario"],row["evidence"],row["protect"],row["reference"],row["plan"]["ops"]]) for row in rows]
                            if split=="train" and any(seeds[k]+amount>4 for k,amount in Counter(keys).items()): problems.append("seed-rewrite-limit")
                            if problems:
                                skipped.update(set(problems)); continue
                            pair_id=f"{pkg}-{split}-{bucket}-{ordinal+1:05}" if is_pair else None
                            if is_pair: counts[split]["pairs"]+=1
                            for row,hit,h,seed,core in zip(rows,hits,hashes,keys,cores):
                                ordinal+=1; observed.add(h); core_sets[split].add(core)
                                ref=row["reference"]
                                raw=row["text"]; norm=row["normalized"]
                                family=f"{pkg}-{bucket}"
                                rid=f"{pkg}-{split}-{bucket}-{ordinal:05}"
                                if row.get("parent_id"): migration[row["parent_id"]]=rid
                                proj=dict(id=rid,family=family,text=norm,state=row["state"],plan=row["plan"])
                                if row.get("parent_id"): preserved[row["parent_id"].split("-")[0]+"/"+bucket]+=1
                                pure=not PURE_BLOCK.search(raw) and bool(ref.get("signed")) and len(row["evidence"])>0
                                genuine=pure and len(set(ref.get("modules",[])))>=2 and len(set(row["evidence"]))>=2 and len(hit["active"])>=2
                                counts[split].update({"rows":1,"symptom":int(pure),"cross":int(genuine),"preserve":bool(row["protect"] or ref.get("only")),"consultOrConfirm":row["plan"]["status"]!="ok" or "confirm" in ref})
                                if "style" in ref: counts[split]["termInText"]+=int(ref["style"] in raw)
                                if "curve" in ref: counts[split]["curvePass"]+=1
                                if ref.get("implicitEq"): counts[split]["narrowWithoutBandOrQ"]+=1
                                buckets[split+"/"+pkg+"/"+bucket]+=1
                                if split=="train": seeds[seed]+=1
                                audit={**proj,"raw":raw,"core":row.get("core",raw),"case":ref,"evidence":row["evidence"],"protect":row["protect"],"seed":hashlib.sha256(seed.encode()).hexdigest()[:20],"context":row["scenario"],"pair_id":pair_id,"result":hit,"parent_id":row.get("parent_id")}
                                audits[split].write(dump(audit)+"\n")
                                if split=="train":
                                    total_train.append((hashlib.sha256(rid.encode()).digest(),dump(proj)))
                                else: files[split].write(dump(proj)+"\n")
                                counts[split]["exactFour"]+=int(bucket=="four" and pkg=="D")
                        if tries>max(4000,want*22) and ordinal<want: raise RuntimeError(f"{split}/{pkg}/{bucket} {ordinal}/{want} {skipped}")
                    reject.update(skipped)
                print(split,pkg,dict(counts[split]),flush=True)
        train_file=writer("sft/train.jsonl")
        for _,line in sorted(total_train): train_file.write(line+"\n")
        proc.stdin.close()
        if proc.wait(): raise RuntimeError("executor process failed")
    for rel in ["sft/train.jsonl","sft/holdout.jsonl","dev/cases.jsonl","sealed/test.jsonl","review/train.jsonl","sealed/review.jsonl"]:
        published[rel]=hashfile(work/rel)
    with (work/"review/v1迁移.jsonl").open("w",encoding="utf8",newline="\n") as f:
        for old in lines(V1/"sft/train.jsonl"):
            parent=old["id"]
            f.write(dump(dict(parent_id=parent,new_id=migration.get(parent),decision="复验保留" if parent in migration else "本版换题",family=old["family"]))+"\n")
    # Fixed, stratified selection. Selection alone does not certify an independent review.
    sampled={}
    ordered_train=sorted(total_train)
    for offset in range(0,len(ordered_train),1000):
        strata=defaultdict(list)
        for _,line in ordered_train[offset:offset+1000]:
            row=json.loads(line); strata[row["family"]].append(row["id"])
        sizes={k:len(v)//20 for k,v in strata.items()}
        remaining=min(50,sum(map(len,strata.values())))-sum(sizes.values())
        for k in sorted(strata,key=lambda k:(-(len(strata[k])%20),k))[:remaining]: sizes[k]+=1
        for k,ids in strata.items():
            ordered=sorted(ids,key=lambda rid:hashlib.sha256(("audit-1204/"+rid).encode()).digest())
            sampled.update({rid:offset//1000+1 for rid in ordered[:sizes[k]]})
    with (work/"review/待独立审校.jsonl").open("w",encoding="utf8",newline="\n") as f:
        for row in lines(work/"review/train.jsonl"):
            if row["id"] in sampled: f.write(dump({**row,"train_shard":sampled[row["id"]]})+"\n")
    for s,tot,minimum,cross,pairs in [("train",120000,48000,18000,0),("dev",2400,960,360,600),("test",3600,1440,540,900)]:
        for field,target in [("rows",tot),("symptom",minimum),("cross",cross),("pairs",pairs)]:
            if counts[s][field]<target: failures.append(f"{s}.{field} {counts[s][field]}/{target}")
    if len(seeds)<24000 or max(seeds.values())>4: failures.append("训练种子配额")
    for rel in ["review/v1迁移.jsonl","review/待独立审校.jsonl"]: published[rel]=hashfile(work/rel)
    manifest=dict(version=REV,counts=dict(counts),quotas=dict(buckets),retained=dict(preserved),candidateRejections=dict(reject),files=published,
        retainedFirstCorpus=sum("-R" in k for k in migration),generatorHashes={name:hashfile(ROOT/name) for name in ["设计.py","生成.py","验算.mjs"]},
        contractHashes={str(p.relative_to(REPO)):hashfile(p) for p in [VOICE/"contract/canonicalize.ts",VOICE/"contract/kb.ts",VOICE/"normalize.py",VOICE/"schema/targets.json",VOICE/"schema/voice-plan.schema.json",REPO/"src/renderer/src/eq/curve.ts"]},
        history=parents,trainingSeedSignatures=len(seeds),maxRowsPerRecordedSeed=max(seeds.values()),sampledForReview=len(sampled),independentReviewCompleted=0,
        independentBlindAuthorship=False,automatedFailures=failures,trainingApproved=False)
    (work/"manifest.json").write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding="utf8")
    return manifest

if __name__=="__main__":
    probe="--probe" in sys.argv
    versions=ROOT/"版本"; versions.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".build-",dir=versions) as tmp:
        work=Path(tmp)/"output"; work.mkdir()
        manifest=generate(work,probe)
        if probe: print("probe OK",manifest["counts"])
        else:
            dest=versions/hashfile(work/"manifest.json")[:16]
            if not dest.exists(): os.rename(work,dest)
            print("交付",dest,manifest["automatedFailures"])
            if manifest["automatedFailures"]: sys.exit(2)

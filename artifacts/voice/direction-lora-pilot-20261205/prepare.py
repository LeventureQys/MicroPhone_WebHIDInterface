"""Prepare a frozen paired correction experiment with an isolated M4 parent."""
from pathlib import Path
import hashlib
import json
import random
import sys

RUN = Path(__file__).resolve().parent
ROOT = RUN.parents[2]
VOICE = ROOT / "tools/voice"
PARENT = VOICE / "train/out/m001-listening-m4"
sys.path.insert(0, str(PARENT))
sys.path.insert(0, str(VOICE))
from common import batch, factory, ok, read, tune, write
from normalize import normalize

def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def dump(path, doc):
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf8")

NAMES = {"lowEnd": ("低音", "低频量感"), "loudness": ("音量", "整体响度"),
         "compression": ("压缩", "压缩强度")}
TRAIN = [
    ("把{}往上调一点", "把{}往下调一点"),
    ("{}稍微提高一些", "{}稍微降低一些"),
    ("请上调一点{}", "请下调一点{}"),
    ("让{}略微强一点", "让{}略微弱一点"),
    ("{}只加一点点", "{}只减一点点"),
    ("只动{}，稍微调高", "只动{}，稍微调低"),
    ("录这段的时候，给我稍微增加{}", "录这段的时候，给我稍微减少{}"),
    ("我想把{}小幅调大，余下照旧", "我想把{}小幅调小，余下照旧"),
]
TEST = [
    ("麻烦把这边的{}调高一丁点吧", "麻烦把这边的{}调低一丁点吧"),
    ("回听以后我想让{}比刚才多一点点", "回听以后我想让{}比刚才少一点点"),
    ("{}这个量，帮我轻轻往上推一点", "{}这个量，帮我轻轻往下收一点"),
    ("其它都合适，只想把{}略微增强", "其它都合适，只想把{}略微减弱"),
    ("这条口播的{}可以再添少许", "这条口播的{}可以再减去少许"),
]
def state(i):
    return {**factory(), "eq.band3.gain": [-2, 0, 2, 4][i % 4],
            "comp.Enable": 1, "comp.MakeUpGain": [3, 6, 7, 9][i % 4],
            "comp.Threshold": [-18,-22,-14,-24][i % 4], "comp.Rate": [4,5,3,6][i % 4]}

def row(id_, text, s, plan, family, **fields):
    return dict(id=id_, text=normalize(text), state=s, plan=plan, family=family, **fields)

def direction_rows(patterns, testing=False):
    result = []
    for target, names in NAMES.items():
        for i, forms in enumerate(patterns):
            for j, name in enumerate((names[i % 2],) if testing else names):
                pair = f"{target}-{i}-{j}"
                for phrasing, side in zip(forms, ("more", "less")):
                    item = row(pair+"-"+side, phrasing.format(name), state(i+j),
                               ok([tune(target, side)], "稍微" + ("增加" if side=="more" else "减少") + names[0]),
                               "transfer" if testing else "tune", target=target, side=side, pair=pair)
                    result.append(item)
    return result

def no(action, question=False):
    if question:
        return dict(v=1,status="clarify",ops=[],question=action,say="",confidence=0.5)
    return dict(v=1,status="unsupported",ops=[],say=action,confidence=1)

def signed(target, side):
    factor=1 if side=="more" else -1
    values={"lowEnd":{"eq.band3.gain":2}, "loudness":{"comp.MakeUpGain":1.5},
            "compression":{"comp.Threshold":-3,"comp.Rate":1}}[target]
    return {key:amount*factor for key,amount in values.items()}

def prepare():
    rng=random.Random(20261205)
    train=direction_rows(TRAIN)
    held=direction_rows(TEST,True)
    for start in (0,2):
        initial={**factory(),"eq.band3.gain":start}
        for word,side in (("调高","more"),("调低","less")):
            held.append(row(f"live-{start}-{side}",f"请你把低音{word}一点。",initial,
                            ok([tune("lowEnd",side)],""),"reported",target="lowEnd",side=side,pair=f"live-{start}"))
    for text in ["先不动低音，只是想了解增强的效果","别改低音，保留原样就行","音量先不调整","不要调压缩，先保持",
                 "低频维持原样不要做调整","我只想了解响度调低后会怎样，先别动","这次不用调压缩强度","先别动整体响度",
                 "把原声升两个半音，只接受变调","人声基频往下移一个全音","把音高升八度，不要调均衡器","只做实时变声，把我的基频移高"]:
        train.append(row("bound-"+str(len(train)),text,state(len(train)),no("这次保持原设置"),"boundary"))
    for text in ["低音该往哪边调还没决定","我还没拿定主意要加强还是减弱压缩","想动音量但不确定应该加还是减","我没想好是要更重的低频还是更低的音高"]:
        train.append(row("ask-"+str(len(train)),text,state(len(train)),no("请问你希望怎么调整？",True),"boundary"))
    for i,text in enumerate(["我是在问低音增加会有什么听感，先不要执行","目前音量正好，请维持原样","现在不用动压缩",
                             "只想把人声基频降低两个半音，低频均衡保持","说话的音高升一个全音，其它参数别改",
                             "低音该加还是该减我没拿准，请先问我","压缩该增还是减我没决定，你先问清楚","还没想好要增加响度还是降低响度，先别执行"]):
        held.append(row(f"guard-{i}",text,state(i),no("保持当前设置"),"guard"))
    # Keep regression items distinct from new training and stratify by historical M4 task.
    old=read(PARENT/"train.jsonl")
    by_family={}
    for r in old: by_family.setdefault(r["family"],[]).append(r)
    for group in by_family.values(): rng.shuffle(group)
    replay=[]
    while len(replay)<48:
        for group in by_family.values():
            if group and len(replay)<48: replay.append(group.pop())
    for r in replay:
        train.append({**r,"family":"replay","text":normalize(r["text"])})
    old_eval=read(PARENT/"holdout.jsonl")
    seen_hist=set()
    for r in old_eval:
        if r["family"] not in seen_hist:
            seen_hist.add(r["family"]); held.append({**r,"id":"legacy-"+r["id"],"text":normalize(r["text"]),"family":"legacy"})
    assert len(train)==160 and not ({r['text'] for r in train}&{r['text'] for r in held})
    assert len({r["text"] for r in train})==len(train)
    for pool in (train,held):
        results=batch("eval-plan.mjs",pool)
        for r,res in zip(pool,results):
            if "target" in r:
                assert res["delta"]==signed(r["target"],r["side"]), (r["id"],res["delta"])
            if r["family"] in ("boundary","guard"):
                assert not res["delta"]
            if pool is held:
                r["expectedDelta"]=res["delta"]
                r["expectedTier"]=res["tier"]
    rng.shuffle(train)
    write(RUN/"train.jsonl",train); write(RUN/"evaluation.jsonl",held)
    cfg=json.loads((PARENT/"config.json").read_text("utf8"))
    cfg["initialAdapter"]=(PARENT/"adapter").relative_to(ROOT).as_posix()
    cfg["data"]=(RUN/"train.jsonl").relative_to(ROOT).as_posix()
    cfg["out"]=(RUN/"adapter").relative_to(ROOT).as_posix()
    cfg["train"]["seed"]=20261205
    dump(RUN/"config.json",cfg)
    dump(RUN/"design.json",dict(seed=20261205,plannedUpdates=40,train=160,pairedTrain=96,boundaryTrain=16,replay=48,
             testCounts={f:sum(r['family']==f for r in held) for f in sorted({r['family'] for r in held})},
             gate="Both gains for reported pair, transfer sign and magnitude with no extra writes, zero unauthorized writes, no legacy regressions vs M4",
             directionMetric="Exact affected fields, matching signs; strict metric also requires exact engineering deltas",
             guardMetric="clarify or unsupported with no ops and zero writes",legacyMetric="exact status, tier, and writes",
             hashes={f:digest(RUN/f) for f in ("train.jsonl","evaluation.jsonl","config.json")},
             parentSha256=digest(PARENT/"adapter/adapter_model.safetensors")))

if __name__=="__main__": prepare()

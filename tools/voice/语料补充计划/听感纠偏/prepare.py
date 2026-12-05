"""从首轮训练快照生成听感纠偏训练集。运行位置不限，输出到 train/out。"""
import json
import random
import re
from collections import defaultdict
from pathlib import Path

VOICE = Path(__file__).resolve().parents[2]
ROOT = VOICE.parents[1]
PILOT = VOICE / "train/out/m001-corpus-20261202"
OUT = PILOT.with_name("m001-tone-repair-v1")

# 同样的声源、说话人、强度词可以对应相反的设备动作。
# 三列是语义标签、期望回复、训练句干。验收用语独立编写。
GROUPS = {
    "brightness.less.slight": ("稍收高频亮度", [
        "想让音色阴沉一些", "帮我调得略微阴沉些", "我想让它听上去再阴沉点儿",
        "音色调的稍微阴沉点", "只想听感暗一丁点", "把声音弄得阴沉一点点",
        "低音原样留着，声音稍微阴沉些", "想稍微阴沉一些，别改低频", "低音不动，只把高频收一点",
        "还嫌太亮，想阴沉一点点", "把高端的亮度轻轻收一收",
    ]),
    "brightness.more.slight": ("稍提亮度", [
        "现在太阴沉了请稍微提亮", "有点过暗，往亮的方向来一点", "听着阴沉，想亮一些",
        "别调阴沉，只给我亮一点点", "我觉得过于阴沉，帮我稍微调亮些",
    ]),
    "warmth.more.slight": ("稍微增加厚度", [
        "声音想稍微加厚些", "只想厚实一点点", "想再暖厚一点，亮度保持原样",
        "别做暗，只想人声更厚点儿",
    ]),
    "muddiness.more.slight": ("稍加闷感", [
        "想让音色稍微闷些", "闷感请再加一点", "就是想更闷一点点",
        "不用加厚，我想要略微闷一点",
    ]),
    "brightness.less.strong": ("明显收低亮度", [
        "请把音色调得非常阴沉", "想要明显更阴沉的音色", "大幅收掉亮度，想特别阴沉",
    ]),
    "unsupported": ("保持当前设置", [
        "先别执行，只想问怎样把声音调阴沉", "低频保持原状就行", "只解释怎样变暗，暂时别调",
    ]),
    "pitch": ("设备不支持实时改变音高", [
        "想把人声音高移低两个半音", "把调子降一个八度", "想要真正降三个半音",
    ]),
}
TEST = {
    "brightness.less.slight": ["把我的声音调的阴沉一点", "我想要声音变阴沉一点", "这段旁白想阴沉一点，低音保持现在这样",
                              "低频别动，把高频轻轻收一点", "这条口播亮过头，帮忙稍微弄阴沉点儿"],
    "brightness.more.slight": ["声音现在太阴沉了，想亮一点", "不要再变暗了，给人声添一点亮度"],
    "warmth.more.slight": ["我想要声音变厚一点", "给配音添一丁点厚度"],
    "muddiness.more.slight": ["我想要声音变闷一点", "我想给这段话加一点闷感"],
    "brightness.less.strong": ["这段独白想要非常阴沉的音色"],
    "unsupported": ["低音先保持现在这样", "先不动，我只是想问阴沉一点怎么调"],
    "pitch": ["我想把音高降低两个半音", "帮角色的原声音高降三个半音"],
}

def read(path):
    with path.open(encoding="utf-8") as source:
        return [json.loads(line) for line in source if line.strip()]

def identity(text):
    return re.sub(r"[\W_]", "", text.casefold())

def write(path, rows):
    with path.open("w", encoding="utf-8", newline="\n") as dest:
        for row in rows:
            dest.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")

def make_row(key, text, state, prefix, index):
    ops = []
    if "." in key:
        target, direction, strength = key.split(".")
        ops.append(dict(kind="tune", target=target, direction=direction, strength=strength))
    plan = dict(v=1, status="ok" if ops else "unsupported", ops=ops, say=GROUPS[key][0], confidence=1)
    return dict(id=f"{prefix}-{index}", family="听感纠偏-" + key, text=text, state=state, plan=plan)

def main():
    rng = random.Random(20261202)
    OUT.mkdir(exist_ok=True)
    pilot = read(PILOT / "train.jsonl")
    snapshots = [row["state"] for row in pilot if row.get("state")]
    state = read(PILOT / "probes.jsonl")[0]["state"]
    test = []
    for key, texts in TEST.items():
        for text in texts:
            test.append(make_row(key, text, state, "tone-test", len(test)))
    seen = {identity(row["text"]) for row in test + read(PILOT / "holdout.jsonl") + read(PILOT / "probes.jsonl")}
    train = []
    for key, (_, stems) in GROUPS.items():
        for stem in stems:
            for prefix in ["", "小唐，", "录这一段的时候，", "这回给角色配音，"]:
                text = prefix + stem
                if identity(text) not in seen:
                    seen.add(identity(text))
                    train.append(make_row(key, text, rng.choice(snapshots), "tone-train", len(train)))
    new_count = len(train)
    buckets = defaultdict(list)
    for row in rng.sample(pilot, len(pilot)):
        buckets[row.get("family", "历史回放")].append(row)
    replay = []
    while len(replay) < 128:
        for bucket in buckets.values():
            if bucket and len(replay) < 128:
                row = bucket.pop()
                if identity(row["text"]) not in seen:
                    seen.add(identity(row["text"]))
                    replay.append(row)
        if not any(buckets.values()) and len(replay) < 128:
            raise ValueError("回放样本不足")
    train.extend(replay)
    rng.shuffle(train)
    write(OUT / "train.jsonl", train)
    # 训练时的验证损失仅使用首轮开发样本。独立措辞保留到量化后验收。
    write(OUT / "holdout.jsonl", read(PILOT / "holdout.jsonl")[:32])
    write(OUT / "acceptance.jsonl", test)
    cfg = json.loads((PILOT / "config.json").read_text(encoding="utf-8"))
    cfg.update(initialAdapter=(PILOT / "adapter").relative_to(ROOT).as_posix(),
               data=(OUT / "train.jsonl").relative_to(ROOT).as_posix(),
               out=(OUT / "adapter").relative_to(ROOT).as_posix())
    (OUT / "config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"新增 {new_count}，回放 {len(replay)}，专项验收 {len(test)}")

if __name__ == "__main__":
    main()

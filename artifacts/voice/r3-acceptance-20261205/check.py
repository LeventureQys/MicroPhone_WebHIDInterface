"""Read-only acceptance probes for the frozen r3 delivery. Run from the repository root."""
from collections import Counter, defaultdict
from pathlib import Path
import hashlib
import json
import re
import subprocess


OUT = Path(__file__).resolve().parent
REPO = OUT.parents[2]
VOICE = REPO / "tools/voice"
BASE = VOICE / "语料补充计划/四期方向修复"
DATA = BASE / "版本/phase4-r3"
TOOLS = BASE / "工具"
SPLITS = {"train": "review/train.jsonl", "dev": "dev/cases.jsonl", "test": "sealed/review.jsonl"}
NODE = Path.home() / ".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
NODE_CMD = [str(NODE), "--no-warnings", "--import", "./tools/voice/register-loader.mjs"]
FIELDS = {
    "lowEnd": {"eq.band3.gain": [2, 4, 6]},
    "loudness": {"comp.MakeUpGain": [1.5, 3, 6]},
    "compression": {"comp.Threshold": [-3, -6, -10], "comp.Rate": [1, 2, 3]},
}
# Annotated from the literal request before reading the proposed switch operation.
SWITCHES = {
    "把麦克风静音开了": ("mute", True), "帮我把麦克风关掉": ("mute", True),
    "监听打开让我听听": ("monitor", True), "关掉监听别让我听见": ("monitor", False),
    "我现在要闭麦": ("mute", True), "打开监听耳返": ("monitor", True),
    "帮我把麦关了": ("mute", True), "取消麦克风静音": ("mute", False),
    "打开电平信号静音": ("signalMute", True), "把电平信号静音关掉": ("signalMute", False),
    "监听先关了我不要听": ("monitor", False),
}
ZH_SWITCH = {"mute": "麦克风静音", "monitor": "监听", "signalMute": "电平信号静音"}
PURE_BLOCK = re.compile(r"\d|降噪|压缩|防爆音|噪声门|门控|限幅|均衡|增益|阈值|频段|分贝|赫兹|毫秒|档位|预设|配方|滤波|提高|提升|降低|加大|减小|调高|调低")
ENABLES = {"eq": None, "enc": "enc.OnOff", "comp": "comp.Enable", "limit": "limit.Enable",
           "noisegate": "noisegate.Enable"}


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def rows(path):
    with path.open(encoding="utf8") as handle:
        for line in handle:
            yield json.loads(line)


def sample(row):
    return {key: row[key] for key in ("id", "raw", "evidence", "plan", "actual")}


def node(args, data):
    proc = subprocess.run(NODE_CMD + args, input=json.dumps(data, ensure_ascii=False) + "\n",
                          text=True, encoding="utf8", capture_output=True, check=True, cwd=REPO)
    return json.loads(proc.stdout)


def collect():
    manifest = json.loads((DATA / "manifest.json").read_text(encoding="utf8"))
    report = {"dataSha256": manifest["files"]["sft/train.jsonl"], "hashMismatches": {},
              "splits": {}, "confirmationDisagreements": [], "confirmationExamples": {}}
    for key, base in (("files", DATA), ("generatorHashes", TOOLS), ("contractHashes", REPO),
                      ("lexicons", TOOLS / "词库")):
        report["hashMismatches"][key] = [p for p, want in manifest[key].items() if digest(base / p) != want]
    clauses = {}
    probe_source = None
    freq_input = []
    regression = list(rows(DATA / "regression/known.jsonl"))
    report["knownRegressionRows"] = len(regression)
    for split, path in SPLITS.items():
        families, classes, fours = Counter(), defaultdict(Counter), Counter()
        confirm, g1, seeds, phrases = Counter(), [], set(), defaultdict(Counter)
        carry, state_pairs = Counter(), defaultdict(list)
        for row in rows(DATA / path):
            cell = row["family"].split("-")[0]
            families[cell] += 1
            if not cell.startswith("G"):
                case = row["case"]
                delta = row["actual"]["delta"]
                modules = {field.split(".")[0] for field in delta}
                active = {m for m in modules if m in ENABLES and (ENABLES[m] is None or
                          row["state"][ENABLES[m]] + delta.get(ENABLES[m], 0) == 1)}
                if (case.get("signed") and not PURE_BLOCK.search(row["raw"]) and
                        len(set(row["evidence"])) >= 2 and len(set(case.get("modules", []))) >= 2 and len(active) >= 2):
                    carry["legacyPureSymptomMultipleEffectiveModules"] += 1
                if row["family"] == "D-four" and len(case.get("exact", {})) == 4:
                    carry["legacyEQExplicitFourTargets"] += 1
                if case.get("curve"):
                    carry["legacyCurveChecked"] += 1
                if case.get("style") and case["style"] in row["raw"]:
                    carry["legacyTermInText"] += 1
                continue
            group = row["state_class"] or "-"
            classes[cell][group] += 1
            seeds.add(row["semantic_seed"])
            if cell == "G3" and group in ("open", "closed"):
                state_pairs[row["text"]].append((group, row["state"]))
            if cell == "G5" and group == "four":
                fours[len(row["actual"]["delta"])] += 1
            if cell == "G6" and group == "confirm":
                core = row["evidence"][0]
                # Restrict the "clean" subset to text with no appended switch name.
                clean = row["raw"].split("，")[0] == core
                target, on = SWITCHES[core]
                op, = row["plan"]["ops"]
                same_target = op["target"] == target
                category = ("differentTarget" if not same_target else
                            "oppositeDirection" if op["on"] != on else "match")
                confirm[category] += 1
                if clean:
                    confirm["clean/" + category] += 1
                if category != "match":
                    report["confirmationDisagreements"].append(row["id"])
                    example_key = category + ("/clean" if clean else "/appended")
                    report["confirmationExamples"].setdefault(example_key, {
                        **sample(row), "sourceIntent": [ZH_SWITCH[target], on]})
            if cell != "G1":
                continue
            op, = row["plan"]["ops"]
            strength, side, target = op["strength"], op["direction"], op["target"]
            key = target + "/" + side
            phrases[key][row["evidence"][0]] += 1
            i = ["slight", "medium", "strong"].index(strength)
            sign = 1 if side == "more" else -1
            want = {field: sign * steps[i] for field, steps in FIELDS[target].items()}
            g1.append((row["id"], target, side, strength, row["state"], row["protect"],
                       row["pair_id"], want == row["actual"]["delta"]))
            if split == "train" and target == "lowEnd":
                freq_input.append(dict(id=row["id"], state=row["state"], plan=row["plan"], text=row["text"]))
                if probe_source is None and strength == "strong" and side == "more":
                    probe_source = row
        g1.sort()
        reconstructable = 0
        cell_counts = Counter()
        for _, target, side, strength, *_ in g1:
            cell_counts["/".join((target, side, strength))] += 1
        for a, b in zip(g1[::2], g1[1::2], strict=True):
            if a[1] == b[1] and {a[2], b[2]} == {"less", "more"} and a[3:6] == b[3:6]:
                reconstructable += 1
        clauses[split] = {(target, text) for target, counter in phrases.items() for text in counter}
        state_changes = Counter()
        for pair in state_pairs.values():
            if len(pair) == 2 and {item[0] for item in pair} == {"open", "closed"}:
                left, right = (item[1] for item in pair)
                state_changes[sum(left[k] != right[k] for k in left)] += 1
        report["splits"][split] = {
            "families": families, "subclasses": classes, "G5fourChangedFields": fours,
            "legacy": carry, "G3sameTextOpenClosedFieldDifferenceHistogram": state_changes,
            "G1expectedDiffMatches": sum(row[-1] for row in g1), "G1rowCount": len(g1),
            "G1cells": cell_counts, "G1nonemptyPairId": sum(bool(row[-2]) for row in g1),
            "G1adjacentOppositePairsSameStateStrengthAndProtection": reconstructable,
            "G1evidenceClauses": phrases, "G6confirmation": confirm, "GseedCount": len(seeds)}
    report["G1phraseOverlap"] = {
        split: {"sharedWithTrain": len(c & clauses["train"]), "total": len(c)}
        for split, c in clauses.items() if split != "train"}
    ref = dict(text=probe_source["raw"], normalized=probe_source["text"], state=probe_source["state"],
               plan=probe_source["plan"], reference=probe_source["case"], protect=probe_source["protect"])
    wrong = {**ref, "plan": {**ref["plan"], "ops": [
        dict(kind="eq", band=3, field="gain", direction="more", strength="slight")]}}
    good, bad = node([str(TOOLS / "验算.mjs")], [ref, wrong])
    report["strengthScorerProbe"] = {"input": sample(probe_source), "correctDelta": good,
                                     "injectedPlan": wrong["plan"], "injectedResult": bad}
    report["lowEndFrequencyProbe"] = node(["--input-type=module", "-e", CURVE_PROBE], freq_input)
    return report


CURVE_PROBE = """
import {readFileSync} from 'node:fs';
import {planToCommand} from './tools/voice/contract/canonicalize.ts';
import {bandGainDb} from './src/renderer/src/eq/curve.ts';
const stats = {rows: 0, highShelf: 0, highShelfAffects1kMoreThan31Hz: 0,
  highShelfOppositeSignAt31Hz: 0, examples: []};
for (const {id, state, plan, text} of JSON.parse(readFileSync(0, 'utf8'))) {
  stats.rows++;
  const bands = Array.from({length: 7}, (_, i) => state['eq.band' + (i + 1) + '.gain']);
  const cmd = planToCommand(plan, {params: state, bands}, {utterance: text, turnId: id});
  const pre = {index: 3};
  for (const f of ['type', 'freq', 'q', 'gain']) pre[f] = state['eq.band3.' + f];
  const post = {...pre};
  for (const w of cmd.bandWrites) if (w.band === 3) post[w.field] = w.value;
  if (pre.type !== 2) continue;
  stats.highShelf++;
  const db = f => bandGainDb(post, f, 48000) - bandGainDb(pre, f, 48000);
  const low = db(31.5), mid = db(1000);
  if (low * (post.gain - pre.gain) < -0.000001) stats.highShelfOppositeSignAt31Hz++;
  if (Math.abs(mid) > Math.abs(low)) {
    stats.highShelfAffects1kMoreThan31Hz++;
    if (stats.examples.length < 2) stats.examples.push({id, text, pre, post, delta31_5Hz: low, delta1kHz: mid});
  }
}
console.log(JSON.stringify(stats));
"""


if __name__ == "__main__":
    result = collect()
    (OUT / "independent-check.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    for key, stats in result["splits"].items():
        print(key, stats["G1expectedDiffMatches"], stats["G1nonemptyPairId"],
              stats["G1adjacentOppositePairsSameStateStrengthAndProtection"], stats["G6confirmation"])
    print(result["hashMismatches"], result["G1phraseOverlap"], result["lowEndFrequencyProbe"])

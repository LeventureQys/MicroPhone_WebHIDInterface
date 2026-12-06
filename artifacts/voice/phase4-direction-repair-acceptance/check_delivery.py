"""Verify exported rows independently of the generator. Run with the candidate version directory."""
from collections import Counter, defaultdict
import argparse
import hashlib
import heapq
import json
from pathlib import Path


OUT = Path(__file__).resolve().parent
VOICE = OUT.parents[2] / "tools/voice"
BASE = VOICE / "语料补充计划/四期方向修复/版本/phase4-r3"
FILES = {"train": "review/train.jsonl", "dev": "dev/cases.jsonl", "reserved": "sealed/review.jsonl"}
SFT = {"train": "sft/train.jsonl", "dev": "sft/holdout.jsonl", "reserved": "sealed/test.jsonl"}
FIELDS = {"lowEnd": {"eq.band3.gain": (2, 4, 6)}, "loudness": {"comp.MakeUpGain": (1.5, 3, 6)},
          "compression": {"comp.Threshold": (-3, -6, -10), "comp.Rate": (1, 2, 3)}}


def rows(path):
    with path.open(encoding="utf8") as stream:
        for line in stream:
            yield json.loads(line)


def fingerprint(data):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).digest()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check(candidate):
    result = {"version": candidate.name, "splits": {}, "errors": Counter(), "examples": {}}
    manifest = json.loads((candidate / "manifest.json").read_text(encoding="utf8"))
    result["candidateManifestSHA256"] = digest(candidate / "manifest.json")
    old_manifest = json.loads((BASE / "manifest.json").read_text(encoding="utf8"))

    def flag(key, rid):
        result["errors"][key] += 1
        examples = result["examples"].setdefault(key, [])
        if len(examples) < 6:
            examples.append(rid)

    for path, want in manifest["files"].items():
        if isinstance(want, dict):
            want = want["sha256"]
        if digest(candidate / path) != want:
            flag("file_hash_mismatch", path)
    for path in SFT.values():
        if digest(BASE/path) != old_manifest["files"][path]:
            flag("previous_version_changed", path)
    global_ids = set()
    blind_questions = []
    split_g1_clauses = {}
    split_g1_pairs = {}
    for split, audit in FILES.items():
        projected = {}
        for row in rows(candidate / SFT[split]):
            rid = row["id"]
            if rid in global_ids:
                flag("duplicate_id", rid)
            global_ids.add(rid)
            projected[rid] = fingerprint(row)
        legacy = {r["id"]: fingerprint(r) for r in rows(BASE/SFT[split]) if not r["family"].startswith("G")}
        counts, family_counts, pairs, state_pairs = Counter(), defaultdict(Counter), defaultdict(list), defaultdict(list)
        g1_cells, g1_evidence, edits, eq4 = Counter(), defaultdict(Counter), Counter(), Counter()
        qa = defaultdict(list)
        for row in rows(candidate / audit):
            rid, state, plan = row["id"], row["state"], row["plan"]
            export = {k: row[k] for k in ("id", "text", "state", "plan", "family")}
            observed = fingerprint(export)
            if projected.pop(rid, None) != observed:
                flag("projection_mismatch", rid)
            cell = row["family"].split("-")[0]
            counts[cell] += 1
            if cell[:1] != "G":
                previous = legacy.pop(rid, None)
                edits["identical" if previous == observed else "changed_or_new"] += 1
                continue
            sub = row.get("state_class") or "-"
            family_counts[cell][sub] += 1
            op = next((o for o in plan["ops"] if o["kind"] == "tune"), None)
            ops = plan["ops"]
            parts = (row.get("actual") or {})
            diff = parts.get("delta", row.get("diff", {}))
            if cell == "G1" and op and op["target"] in FIELDS:
                obj, side, level = op["target"], op["direction"], op["strength"]
                side_key = f"{obj}/{side}"
                g1_cells[f"{side_key}/{level}"] += 1
                for evidence in (row.get("evidence") or [])[:1]:
                    g1_evidence[side_key][evidence] += 1
                pair_id = row.get("pair_id")
                if pair_id:
                    pairs[pair_id].append((obj, level, side, state, row.get("protect", []), rid))
                else:
                    flag("G1_missing_pair_id", rid)
                idx = ("slight", "medium", "strong").index(level)
                sign = 1 if side == "more" else -1
                expect = {f: sign * steps[idx] for f, steps in FIELDS[obj].items()}
                if diff != expect:
                    flag("G1_engineering_delta_differs_from_standard_step", rid)
            if cell == "G3" and sub in ("closed", "open"):
                state_pairs[row.get("pair_id") or row["text"]].append((sub, state, rid))
            if cell == "G5" and len(ops) == 4 and all(o["kind"] == "set" for o in ops):
                keys = {o["param"] for o in ops}
                if {k.split(".")[-1] for k in keys} == {"type", "freq", "gain", "q"}:
                    if any(abs(state[o["param"]] + diff.get(o["param"], 0) - o["value"]) > 1e-6 for o in ops):
                        flag("G5_wrong_final_value", rid)
                    eq4[sum(k in diff for k in keys)] += 1
            if split == "train":
                # Select without consulting the answer. IDs are masked when shown to the reviewer.
                key = (cell, sub)
                rank = int.from_bytes(fingerprint(("r4-semantic-review-v1", rid))[:8], "big")
                question = {"id": rid, "raw": row["raw"], "state": state}
                if len(qa[key]) < 3:
                    heapq.heappush(qa[key], (-rank, rid, question))
                elif rank < -qa[key][0][0]:
                    heapq.heapreplace(qa[key], (-rank, rid, question))
        for rid in projected:
            flag("missing_audit_row", rid)
        checked_pairs = 0
        for pair_id, group in pairs.items():
            if len(group) != 2:
                flag("G1_incomplete_pair", pair_id)
                continue
            a, b = group
            if a[:2] != b[:2] or {a[2], b[2]} != {"more", "less"} or a[3:5] != b[3:5]:
                flag("G1_pair_has_uncontrolled_changes", pair_id)
            else:
                checked_pairs += 1
        g3_control = Counter()
        for pair, group in state_pairs.items():
            if len(group) == 2 and {r[0] for r in group} == {"open", "closed"}:
                changed = [k for k, v in group[0][1].items() if v != group[1][1][k]]
                g3_control[len(changed)] += 1
                if len(changed) != 1 or changed[0] not in ("comp.Enable", "limit.Enable", "enc.OnOff", "noisegate.Enable"):
                    flag("G3_switch_pair_has_other_changes", group[0][2])
            elif pair.startswith("G3-"):
                flag("G3_incomplete_switch_pair", pair)
        split_g1_clauses[split] = {(k, clause) for k, v in g1_evidence.items() for clause in v}
        split_g1_pairs[split] = set(pairs)
        result["splits"][split] = dict(rows=sum(counts.values()), families=counts, subclasses=family_counts,
                                      retainedAF=edits, missingOldAF=len(legacy), G1cells=g1_cells, G1pairs=checked_pairs,
                                      G1coreCounts={k: len(v) for k, v in g1_evidence.items()},
                                      G3changedFieldsInSwitchPairs=g3_control, EQfourActualChanges=eq4)
        if legacy:
            for rid in legacy:
                flag("missing_previous_AF", rid)
        if edits["changed_or_new"]:
            flag("changed_previous_AF", split)
        blind_questions.extend(item[2] for group in qa.values() for item in group)
    for a, b in (("train", "dev"), ("train", "reserved"), ("dev", "reserved")):
        key = a+"_"+b
        result.setdefault("G1sharedCoreByObjectDirection", {})[key] = len(split_g1_clauses[a] & split_g1_clauses[b])
        if split_g1_pairs[a] & split_g1_pairs[b]:
            flag("cross_partition_pair_id", key)
    return result, sorted(blind_questions, key=lambda q: fingerprint(q["id"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--questions", action="store_true")
    args = parser.parse_args()
    result, questions = check(args.candidate)
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output/"delivery.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    if args.questions:
        (args.output/"semantic-questions.jsonl").write_text("".join(json.dumps(q, ensure_ascii=False)+"\n" for q in questions), encoding="utf8")
    print("splits", {k: v["rows"] for k, v in result["splits"].items()}, "flags", dict(result["errors"]))

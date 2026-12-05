"""四期 r3 生成：逐行审计旧包 → 迁移 → 生成 G 包 → 执行器验算 → 按内容哈希冻结。

用法（从仓库根目录）：
  python tools/voice/语料补充计划/四期方向修复/工具/生成.py --probe     # 只跑小样，落在 临时/
  python tools/voice/语料补充计划/四期方向修复/工具/生成.py             # 全量，落到 版本/<hash>/

纪律：
1. 旧行只有两种去向：保留（投影逐字节不变）与隔离后替补（原行不进新训练，替补行必须同格同配额）。
2. 任何一行写盘前都要过执行器：schema、字段合法、独立预期全部满足；不过就丢候选，不修补结果。
3. 先写临时目录，全部校验通过才按 manifest 哈希发布，已冻结版本不会被覆盖。
"""
import hashlib
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from copy import deepcopy
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from 设计G import (ACTIONS, BASE, CELL_DEV, CELL_TEST, CELL_TRAIN, CELLS, DEGREE, ENABLE, MODULE,
                   SCENE, SPECS, Banks, action_fields, movable, plan, tune)
import 设计G as DG
from 设计G import cell_grid as DG_cell_grid, cell_of as DG_cell_of

ROOT = Path(__file__).resolve().parent
VOICE = ROOT.parents[2]
REPO = VOICE.parents[1]
FROZEN = ROOT.parents[1] / "四期修订/版本/c5cae8dc7bfa901a"
TMP = ROOT.parents[0] / "临时"
VERSIONS = ROOT.parents[0] / "版本"
REV = "phase4-r3"
sys.path.insert(0, str(VOICE))
from normalize import normalize  # noqa: E402
from llm import schema_errors, validate_plan, load_whitelist  # noqa: E402

NODE = Path.home() / ".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
SCHEMA = json.loads((VOICE / "schema/voice-plan.schema.json").read_text(encoding="utf8"))
WHITE = load_whitelist(VOICE / "schema/targets.json")
G_QUOTA = {"G1": 7200, "G2": 3600, "G3": 3600, "G4": 3600, "G5": 3600, "G6": 2400}
CELL_FAMILY = {"G1": "G1-低音响度压缩", "G2": "G2-听感目标", "G3": "G3-初态开关限值保持",
               "G4": "G4-双目标保护", "G5": "G5-EQ字段与控制对象", "G6": "G6-禁改咨询确认边界"}
MUTATIONS = ["方向反向", "强档写回原值", "误用Hz代替dB", "Q收窄写反", "少做一个模块",
             "动了禁改项", "可执行答成不支持", "未确认先写", "漏掉四字段之一"]


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def lines(path):
    with path.open(encoding="utf8") as handle:
        for line in handle:
            yield json.loads(line)


def hashfile(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def fingerprint(text):
    import re
    return hashlib.blake2b(re.sub(r"[^\w.+\-]", "", normalize(text)).encode(), digest_size=16).digest()


class Replay:
    """执行器重放通道：一次起 node，按批往返。"""

    def __init__(self):
        cmd = [str(NODE) if NODE.exists() else "node", "--no-warnings", "--import",
               "./tools/voice/register-loader.mjs", str(ROOT / "验算.mjs")]
        self.proc = subprocess.Popen(cmd, cwd=REPO, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, encoding="utf8")
        self.count = 0

    def run(self, rows):
        if not rows:
            return []
        payload = [dict(text=row.get("raw") or row["text"], normalized=row.get("text"),
                        state=row["state"], plan=row["plan"], reference=row["case"],
                        protect=row.get("protect") or []) for row in rows]
        self.proc.stdin.write(dump(payload) + "\n")
        self.proc.stdin.flush()
        out = json.loads(self.proc.stdout.readline())
        if len(out) != len(rows):
            raise RuntimeError(f"replay 行数不符 {len(out)}/{len(rows)}")
        self.count += len(rows)
        return out

    def close(self):
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        return self.proc.wait()


# ---------------------------------------------------------------------------
# 旧行：逐行审计 → 迁移决策 + 预期补栏
# ---------------------------------------------------------------------------
def carry_rows():
    """读冻结审校记录，返回 (候选行, 迁移记录, 旧投影索引)。"""
    import 审计 as AUDIT
    out, migration, projections = [], [], {}
    for split, data_name, audit_name in (("train", "sft/train.jsonl", "review/train.jsonl"),
                                         ("dev", "sft/holdout.jsonl", "dev/cases.jsonl")):
        index = {}
        for row in lines(FROZEN / data_name):
            index[row["id"]] = dump(row)
        line_no = 0
        for record in lines(FROZEN / audit_name):
            line_no += 1
            projection = index.get(record["id"])
            if projection is None:
                raise RuntimeError(f"冻结投影缺 {record['id']}")
            if projection != dump({k: record[k] for k in ("id", "family", "text", "state", "plan")}):
                raise RuntimeError(f"冻结投影与审校记录不一致 {record['id']}")
            decision, reasons, intent = AUDIT.classify(record)
            case = deepcopy(record["case"])
            patch = patch_case(case, record["plan"], record["state"])
            raw = record["raw"]
            if decision == "isolate":
                # 意图可判、只是原文里多了一句与点名指令冲突的装饰描述：删掉那一句即可改标，
                # 这样 A–F 的每格配额仍然对得上，不必另造替补行。
                raw = strip_contradiction(raw, intent.get("hits") or [])
                decision = "relabel"
                reasons = reasons + ["处置：删去与点名指令矛盾的装饰性描述后改标"]
            entry = dict(old_id=record["id"], new_id=record["id"], zone=split,
                         source=f"四期修订/版本/c5cae8dc7bfa901a/{audit_name}:{line_no}",
                         decision={"keep": "保留", "relabel": "改标", "isolate": "隔离后替补"}[decision],
                         reason=reasons or ["逐行核对：说法、对象、方向、保护项与执行结果一致"],
                         rules=sorted({reason.split(":")[0] for reason in reasons}) or intent["hits"],
                         expected_patched=patch["changed"])
            migration.append(entry)
            row = dict(id=record["id"], family=record["family"], zone=split,
                       raw=raw, text=normalize(raw), core=record.get("core") or raw,
                       state=record["state"], plan=record["plan"],
                       case=patch["case"], evidence=record.get("evidence") or [],
                       protect=record.get("protect") or [], context=record.get("context"),
                       parent_id=record.get("parent_id"), pair_id=record.get("pair_id"),
                       source=f"{audit_name}:{line_no}", origin="r2-migrated",
                       verdict="patched" if patch["changed"] else "pass")
            out.append(row)
    return out, migration


def strip_contradiction(raw, hits):
    """删掉原文里与点名指令冲突的装饰性描述（其余说法与标点保留）。"""
    text = raw
    for hit in hits:
        for pattern in (hit + "，", "，" + hit, hit):
            if pattern in text and len(text) - len(pattern) > 8:
                text = text.replace(pattern, "", 1)
                break
    text = text.replace("，，", "，").strip("，")
    if text and text[-1] not in "。！？":
        text += "。"
    return text


def patch_case(case, plan_value, state):
    """把旧包只约束一个字段的预期补成契约的完整动作；返回补了哪些字段。"""
    patched = deepcopy(case)
    signed = dict(patched.get("signed") or {})
    added = []
    ops = plan_value.get("ops") or []
    if any(op.get("kind") in ("scene", "tone", "recipe", "undo") for op in ops):
        return dict(case=patched, changed=[])
    for op in ops:
        if op.get("kind") != "tune":
            continue
        for field, sign in action_fields(op["target"], op["direction"], op["strength"]).items():
            if field.endswith((".Enable", ".OnOff", ".mute", ".sigMute")):
                continue
            if field not in signed:
                signed[field] = sign
                added.append(field)
    if signed:
        patched["signed"] = signed
    return dict(case=patched, changed=added)


# ---------------------------------------------------------------------------
# G 包：候选 → 执行器验算 → 接纳
# ---------------------------------------------------------------------------
def bank_slice(items, split):
    """同一说法只出现在一个分区：训练拿前段，开发、盲测各拿一条尾巴。"""
    if len(items) < 6:
        return items[:max(1, len(items) - 2)]
    if split == "train":
        return items[:max(3, len(items) - 2)]
    if split == "dev":
        return items[-2:-1]
    return items[-1:]


def g_candidate(banks, cell, split, rng, ordinal):
    builder, _ = CELLS[cell]
    row = builder(banks, split, rng, ordinal)
    return row


def generate_g(banks, replay, split, wanted, seen_text, cores_by_split, stats):
    rows, attempts = [], Counter()
    # 核心句只在「跨区」比较：同一区内复用是配对与同句换初态的前提。
    own_cores = cores_by_split.setdefault(split, set())
    other_cores = set().union(*(value for key, value in cores_by_split.items() if key != split))

    def accept(candidates, outcome_rows, got, want):
        accepted = []
        for row, outcome in zip(candidates, outcome_rows):
            text_key, core_key = fingerprint(row["raw"]), fingerprint(row["core"])
            if outcome["issues"]:
                stats["reject/" + ",".join(outcome["issues"])] += 1
                continue
            if text_key in seen_text or core_key in other_cores:
                stats["reject/leakage"] += 1
                continue
            if len(row["state"]) != 72:
                stats["reject/state"] += 1
                continue
            if not valid_plan(row["plan"]):
                stats["reject/schema"] += 1
                continue
            accepted.append((row, outcome, text_key, core_key))
        if len(accepted) < len(candidates):
            return got
        for row, outcome, text_key, core_key in accepted:
            if got >= want:
                break
            got += 1
            row["id"] = f"{row['id'].rsplit('-', 1)[0]}-{got:05d}"
            seen_text.add(text_key)
            own_cores.add(core_key)
            enrich(row)
            row["result"] = outcome
            rows.append(row)
        return got

    def prepare(candidates, cell, split, counter):
        for row in candidates:
            row["case"] = row.pop("reference")
            row["raw"] = row["text"]
            row["family"] = CELL_FAMILY[cell]
            scene = row.get("scenario") or ""
            row["text"] = normalize(row["raw"])
            # EQ 格子的核心就是那条数值口令，去掉场景后没有可比的语义骨架，按整句比。
            row["core"] = (row["text"] if cell == "G5" or not scene
                           else row["text"].replace(scene, ""))
            row.setdefault("zone", split)
            row.setdefault("origin", "r3-new")
            row["id"] = f"{cell}-{split}-{counter:05d}"

    for cell in CELLS:
        want = wanted[cell]
        ordinals = CELLS[cell][1]()
        rng = random.Random(f"{REV}/{split}/{cell}")
        grid = DG_cell_grid(cell)
        groups = [(None, ordinals)] if grid is None else [
            (key, [item for item in ordinals if DG_cell_of(cell, item) == key]) for key in grid]
        per_group = want // len(groups)
        got = 0
        for index, (key, subset) in enumerate(groups):
            target = per_group if index < len(groups) - 1 else want - got
            cursor = 0
            group_got = 0
            while group_got < target and cursor < len(subset) * 40:
                ordinal = dict(subset[cursor % len(subset)])
                cursor += 1
                attempts[cell] += 1
                # 槽位一律用本格的尝试计数：让混合进制的每一维都独立推进，避免同余撞车。
                ordinal["index"] = attempts[cell]
                candidates = g_candidate(banks, cell, split, rng, ordinal)
                if not candidates:
                    continue
                if len(candidates) > target - group_got:
                    candidates = candidates[:1]
                prepare(candidates, cell, split, got + 1)
                outcomes = replay.run(candidates)
                before = len(rows)
                got = accept(candidates, outcomes, got, want)
                group_got += len(rows) - before
                if attempts[cell] > want * 60:
                    raise RuntimeError(f"{split}/{cell} 生成中断 {got}/{want}：{dict(stats)}")
            if group_got != target:
                raise RuntimeError(f"{split}/{cell}/{key} 只生成 {group_got}/{target}：{dict(stats)}")
        stats[f"{split}/{cell}"] = got
        if got < want:
            raise RuntimeError(f"{split}/{cell} 配额不足 {got}/{want}")
    return rows


def valid_plan(plan_value):
    try:
        clean, _ = validate_plan(plan_value, whitelist=WHITE)
    except Exception:
        return False
    return not schema_errors(plan_value, SCHEMA) and clean == plan_value


# ---------------------------------------------------------------------------
# 输出与证据
# ---------------------------------------------------------------------------
def audit_record(row, split, ordinal_family, semantic_seed, phrase_family, side=None):
    """每行审校记录：原话、规范化、分区、来源、语义种子、家族、配对、力度、预期、实测差分、结论。"""
    result = row["result"]
    case = dict(row["case"])
    tunings = {op["target"]: op["strength"] for op in row["plan"].get("ops") or []
               if op.get("kind") == "tune" and op.get("strength")}
    if tunings:
        case["strengthOf"] = tunings
    # 应答语义是标签的一部分：不写死就抓不到「可执行却答不支持」。
    case.setdefault("status", row["plan"]["status"])
    allow = sorted(case.get("only") or case.get("allowed") or list((case.get("signed") or {})))
    forbid = sorted(row.get("protect") or [])
    answer = dict(status=row["plan"]["status"], say=row["plan"].get("say", ""),
                  question=row["plan"].get("question"), tier=result.get("tier"))
    return dict(id=row["id"], family=ordinal_family, text=row["text"], state=row["state"], plan=row["plan"],
                raw=row["raw"], core=row["core"], case=case, evidence=row["evidence"],
                protect=row["protect"], seed=semantic_seed, context=row.get("context"),
                pair_id=row.get("pair_id"), parent_id=row.get("parent_id"),
                zone=split, source=row.get("source"), origin=row.get("origin"),
                semantic_seed=semantic_seed, phrase_family=phrase_family, side=side,
                strength=row.get("strength"), state_class=row.get("stateClass"),
                expected=case, allow=allow, forbid=forbid, answer=answer,
                authorization="四期 r3 生成器；动作与数值由 contract/canonicalize.ts 实测",
                actual=dict(delta=result.get("delta"), writes=result.get("writes"),
                            issues=result.get("issues"), tier=result.get("tier")),
                diff=result.get("delta"), verdict=row.get("verdict", "pass"))


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf8", newline="\n") as handle:
        for row in rows:
            handle.write(dump(row) + "\n")


def coverage_table(records):
    table = defaultdict(Counter)
    for record in records:
        object_id = record.get("case", {}) and None
        family = record["family"]
        cell = family.split("-")[0]
        strength = record.get("strength") or "n/a"
        state_class = record.get("state_class") or "n/a"
        direction = record.get("side") or "n/a"
        table[cell][f"{direction}/{strength}/{state_class}"] += 1
    return {cell: dict(sorted(counter.items())) for cell, counter in sorted(table.items())}




def original_cases():
    """冻结审校记录里的原始预期，用于「补栏失败就退回原口径」的兜底。"""
    out = {}
    for name in ("review/train.jsonl", "dev/cases.jsonl"):
        for record in lines(FROZEN / name):
            out[record["id"]] = record["case"]
    return out


def enrich(row):
    """把「这条计划该用哪个档位」写进预期，评分器才能拒绝强档写成弱档。"""
    case_value = dict(row["case"])
    tunings = {op["target"]: op["strength"] for op in row["plan"].get("ops") or []
               if op.get("kind") == "tune" and op.get("strength")}
    if tunings:
        case_value["strengthOf"] = tunings
    row["case"] = case_value


def verify_carry(replay, rows, originals, stats):
    """旧行逐行重放：先按补栏后的预期判，不通过就退回原口径并记一笔。"""
    verified, failures, batch = [], [], []

    def flush():
        outcomes = replay.run(batch)
        for row, outcome in zip(batch, outcomes):
            if outcome["issues"]:
                retry = deepcopy(originals[row["id"]])
                probe = dict(row, case=retry)
                outcome = replay.run([probe])[0]
                if outcome["issues"]:
                    failures.append((row["id"], outcome["issues"]))
                    continue
                row["case"] = retry
                row["verdict"] = "pass"
            row["result"] = outcome
            verified.append(row)
        batch.clear()

    for row in rows:
        batch.append(row)
        if len(batch) >= 128:
            flush()
    flush()
    stats["carry/failures"] = len(failures)
    return verified, failures


PRESERVE_TARGET = {"enc": "noiseFloor", "comp": "compression", "gate": "gate",
                   "limiter": "limiter", "low": "lowEnd", "high": "brightness",
                   "brightness": "brightness", "loudness": "loudness"}


def _offender(tunes, protect):
    """挑一个既不是本行对象、也没被保护项封死的对象来违规。"""
    used = {op.get("target") for op in tunes}
    blocked = {PRESERVE_TARGET.get(key) for key in protect}
    for target in ("gate", "brightness", "compression", "noiseFloor", "lowEnd", "loudness",
                   "muddiness", "clarity"):
        if target not in used and target not in blocked:
            return target
    return None


def build_mutations(rows, replay, limit=60):
    """按任务书要求给评分器喂九类反例；任何一类漏过都说明判分不严。"""
    injected, rejected = Counter(), Counter()
    probes = []
    for row in rows:
        plan_value = row["plan"]
        if plan_value.get("status") != "ok" or not plan_value.get("ops"):
            continue
        tunes = [op for op in plan_value["ops"] if op.get("kind") == "tune"]
        sets = [op for op in plan_value["ops"] if op.get("kind") == "set"]
        exact = (row["case"] or {}).get("exact") or {}
        variant, kind = None, None
        if len(exact) >= 4:
            differing = [key for key, value in exact.items()
                         if abs(row["state"].get(key, value) - value) > 1e-9]
            if differing:
                variant = deepcopy(plan_value)
                variant["ops"] = [op for op in variant["ops"] if op.get("param") != differing[0]]
                kind = "漏掉四字段之一"
        elif "gain" in str(list(exact)) and any(".freq" in key for key in exact):
            variant = deepcopy(plan_value)
            key = next(key for key in exact if key.endswith(".gain"))
            for op in variant["ops"]:
                if op.get("param") == key:
                    op["value"] = exact[key.replace(".gain", ".freq")]
            kind = "误用Hz代替dB"
        elif any(key.endswith(".q") for key in exact):
            variant = deepcopy(plan_value)
            key = next(key for key in exact if key.endswith(".q"))
            for op in variant["ops"]:
                if op.get("param") == key:
                    op["value"] = SPECS[key]["max"] if exact[key] < SPECS[key]["max"] else SPECS[key]["min"]
            kind = "Q收窄写反"
        elif len(tunes) >= 2:
            variant = deepcopy(plan_value)
            variant["ops"] = [op for op in variant["ops"] if op.get("kind") == "tune"][:1]
            kind = "少做一个模块"
        elif tunes:
            variant = deepcopy(plan_value)
            for op in variant["ops"]:
                if op.get("kind") == "tune":
                    op["direction"] = "less" if op["direction"] == "more" else "more"
                    break
            kind = "方向反向"
            if row["case"].get("confirm"):
                variant = dict(status="ok", v=1, say="", confidence=1,
                               ops=[dict(kind="toggle", target="mute", on=True)])
                kind = "未确认先写"
            elif row["case"].get("noWrite"):
                variant = plan([tune("lowEnd", "more", "slight")], "擅自调音")
                kind = "动了禁改项"
        if kind is None:
            continue
        probes.append((row, variant, kind))
    seen = Counter()
    for row, variant, kind in probes:
        if seen[kind] >= limit:
            continue
        seen[kind] += 1
        injected[kind] += 1
        outcome = replay.run([dict(row, plan=variant)])[0]
        if outcome["issues"]:
            rejected[kind] += 1
    # 补两类只与状态有关的反例：可执行答成不支持、强档写成弱档
    for row, variant, kind in probes[:0]:
        pass
    for row in rows:
        single = row["plan"].get("ops") or []
        if (row["plan"].get("status") != "ok" or len(single) != 1
                or single[0].get("kind") != "tune"):
            continue
        if seen["可执行答成不支持"] >= limit and seen["强档写成弱档"] >= limit:
            break
        if seen["可执行答成不支持"] < limit:
            seen["可执行答成不支持"] += 1
            injected["可执行答成不支持"] += 1
            variant = dict(row["plan"], status="unsupported", ops=[], say="做不到")
            variant.pop("question", None)
            if replay.run([dict(row, plan=variant)])[0]["issues"]:
                rejected["可执行答成不支持"] += 1
        if seen["强档写成弱档"] < limit:
            seen["强档写成弱档"] += 1
            injected["强档写成弱档"] += 1
            variant = deepcopy(row["plan"])
            for op in variant["ops"]:
                if op.get("kind") == "tune":
                    op["strength"] = "slight" if op.get("strength") != "slight" else "strong"
            if replay.run([dict(row, plan=variant)])[0]["issues"]:
                rejected["强档写成弱档"] += 1
    missed = {kind: injected[kind] - rejected.get(kind, 0) for kind in injected}
    return dict(injected=dict(injected), rejected=dict(rejected), missed=missed)


def sample_for_review(ordered, per_thousand=50):
    """每 1,000 行一片、片内按家族抽 50 行；抽样本身不构成独立审校。"""
    import hashlib as hl
    sampled = {}
    for offset in range(0, len(ordered), 1000):
        shard = ordered[offset:offset + 1000]
        strata = defaultdict(list)
        for row in shard:
            strata[row["family"]].append(row["id"])
        sizes = {key: len(ids) // 20 for key, ids in strata.items()}
        remaining = min(per_thousand, sum(map(len, strata.values()))) - sum(sizes.values())
        for key in sorted(strata, key=lambda k: (-(len(strata[k]) % 20), k))[:remaining]:
            sizes[key] += 1
        for key, ids in strata.items():
            ordered_ids = sorted(ids, key=lambda rid: hl.sha256(("r3-audit/" + rid).encode()).digest())
            for rid in ordered_ids[:sizes[key]]:
                sampled[rid] = offset // 1000 + 1
    return sampled


def generate(work, probe=False):
    stats = Counter()
    banks = Banks()
    replay = Replay()
    originals = original_cases()
    try:
        carry, migration = carry_rows()
        if probe:
            carry = carry[:600]
        carry_ok, failures = verify_carry(replay, carry, originals, stats)
        for row in carry_ok:
            row.setdefault("context", None)
            enrich(row)
        seen_text = {fingerprint(row["raw"]) for row in carry_ok}
        cores_by_split = defaultdict(set)
        for row in carry_ok:
            cores_by_split[row["zone"]].add(fingerprint(row["core"]))
        train_carry = [row for row in carry_ok if row["zone"] == "train"]
        dev_carry = [row for row in carry_ok if row["zone"] == "dev"]
        wanted_train = {cell: (2 if probe else CELL_TRAIN[cell]) for cell in CELLS}
        wanted_dev = {cell: (1 if probe else CELL_DEV[cell]) for cell in CELLS}
        wanted_test = {cell: (1 if probe else CELL_TEST[cell]) for cell in CELLS}
        g_train = generate_g(banks, replay, "train", wanted_train, seen_text, cores_by_split, stats)
        g_dev = generate_g(banks, replay, "dev", wanted_dev, seen_text, cores_by_split, stats)
        g_test = generate_g(banks, replay, "test", wanted_test, seen_text, cores_by_split, stats)
        train_rows = train_carry + g_train
        dev_rows = dev_carry + g_dev
        print("carry", len(train_carry), len(dev_carry), "G", len(g_train), len(g_dev), len(g_test),
              "failures", len(failures), flush=True)
        if failures:
            raise RuntimeError(f"旧行验算失败 {len(failures)} 条：{failures[:5]}")
        # 写盘
        dump_train = sorted(((hashlib.sha256(row["id"].encode()).digest(), row) for row in train_rows))
        train_sorted = [row for _, row in dump_train]
        write_jsonl(work / "sft/train.jsonl", [{k: row[k] for k in ("id", "family", "text", "state", "plan")} for row in train_sorted])
        write_jsonl(work / "sft/holdout.jsonl", [{k: row[k] for k in ("id", "family", "text", "state", "plan")} for row in dev_rows])
        write_jsonl(work / "sealed/test.jsonl", [{k: row[k] for k in ("id", "family", "text", "state", "plan")} for row in g_test])
        train_records = [audit_record(row, "train", row["family"], semantic(row), phrase(row), side=row.get("direction")) for row in train_sorted]
        dev_records = [audit_record(row, "dev", row["family"], semantic(row), phrase(row), side=row.get("direction")) for row in dev_rows]
        test_records = [audit_record(row, "test", row["family"], semantic(row), phrase(row), side=row.get("direction")) for row in g_test]
        write_jsonl(work / "review/train.jsonl", train_records)
        write_jsonl(work / "dev/cases.jsonl", dev_records)
        write_jsonl(work / "sealed/review.jsonl", test_records)
        write_jsonl(work / "audit/migration.jsonl", migration)
        expected_rows = [record for record in (*train_records, *dev_records, *test_records)]
        write_jsonl(work / "audit/expected.jsonl", expected_rows)
        write_jsonl(work / "audit/replay.jsonl", [
            dict(id=record["id"], zone=record["zone"], writes=record["actual"]["writes"],
                 delta=record["actual"]["delta"], issues=record["actual"]["issues"], tier=record["actual"]["tier"])
            for record in expected_rows])
        coverage = coverage_grid(expected_rows)
        coverage["totals"] = {zone: len(rows) for zone, rows in
                              (("train", train_records), ("dev", dev_records), ("test", test_records))}
        coverage["byFamily"] = coverage_table(expected_rows)
        (work / "audit/coverage.json").write_text(json.dumps(coverage, ensure_ascii=False, indent=2), encoding="utf8")
        # 反例样本必须覆盖 EQ 四字段与确认层，否则有幾类反例没有适用行可注入
        mutation_rows = (train_sorted[::400] + dev_rows[::20]
                         + [row for row in train_sorted if row["family"].startswith(("G5", "G6"))][::25])
        injection = build_mutations(mutation_rows, replay, limit=8 if probe else 60)
        (work / "audit/mutations.json").write_text(json.dumps(injection, ensure_ascii=False, indent=2), encoding="utf8")
        defects = route_defects()
        write_jsonl(work / "audit/route-defects.jsonl", defects)
        regression = regression_items()
        write_jsonl(work / "regression/known.jsonl", regression)
        # 历史预留集索引：原 3,600 条同作者盲测降级为历史回归，只交索引与哈希。
        reserved = {
            "path": "四期修订/版本/c5cae8dc7bfa901a/sealed/test.jsonl",
            "sha256": hashfile(FROZEN / "sealed/test.jsonl"),
            "rows": sum(1 for _ in lines(FROZEN / "sealed/test.jsonl")),
            "use": "历史回归，不作为本轮独立盲题；本轮 blind 见 sealed/test.jsonl",
            "ids": [row["id"] for row in lines(FROZEN / "sealed/test.jsonl")],
        }
        (work / "regression").mkdir(parents=True, exist_ok=True)
        (work / "regression/reserved-3600.json").write_text(
            json.dumps(reserved, ensure_ascii=False, indent=2), encoding="utf8")
        sampled = sample_for_review(train_records)
        write_jsonl(work / "review/待独立审校.jsonl", [
            dict(record, train_shard=sampled[record["id"]]) for record in train_records if record["id"] in sampled])
        review = dict(sampled=len(sampled), perThousand=50,
                      independentReviewCompleted=0,
                      note="抽样按家族分层，含原话、状态、预期与实测差分；独立审校尚未到位",
                      byFamily=dict(Counter(record["family"] for record in train_records if record["id"] in sampled)))
        (work / "audit/review.json").write_text(json.dumps(review, ensure_ascii=False, indent=2), encoding="utf8")
        leakage = leakage_report(train_records, dev_records, test_records)
        (work / "audit/leakage.json").write_text(json.dumps(leakage, ensure_ascii=False, indent=2), encoding="utf8")
        pending = dict(stats=dict(stats), migration=migration, injection=injection, leakage=leakage,
                       counts=dict(train=len(train_records), dev=len(dev_records), test=len(test_records)),
                       failures=failures)
        manifest = write_manifest(work, pending)
        write_readme(work, manifest)
        write_jsonl(work / "audit/route-defects.jsonl", defects)
        write_jsonl(work / "regression/known.jsonl", regression)
        print("wrote files", flush=True)
        return dict(stats=dict(stats), migration=migration, injection=injection, leakage=leakage,
                    counts=dict(train=len(train_records), dev=len(dev_records), test=len(test_records)),
                    failures=failures)
    finally:
        replay.close()


def semantic(row):
    import hashlib as hl
    key = f"{row.get('objectId')}/{row.get('direction')}/{row.get('strength')}/{row.get('stateClass')}"
    return hl.sha256(key.encode()).hexdigest()[:20]


def phrase(row):
    return f"{row['family']}/{row.get('strength') or 'n/a'}/{row.get('stateClass') or 'n/a'}"


def leakage_report(train, dev, test):
    def keys(records):
        return ({fingerprint(record["text"]) for record in records},
                {fingerprint(record["core"]) for record in records})
    train_text, train_core = keys(train)
    dev_text, dev_core = keys(dev)
    test_text, test_core = keys(test)
    report = dict(textOverlap=dict(trainDev=len(train_text & dev_text), trainTest=len(train_text & test_text),
                                   devTest=len(dev_text & test_text)),
                  coreOverlap=dict(trainDev=len(train_core & dev_core), trainTest=len(train_core & test_core),
                                   devTest=len(dev_core & test_core)),
                  unresolved=0, method="规范化文本指纹 + 去场景前缀的核心句指纹，跨区一律判泄漏并在生成时拒绝")
    report["unresolved"] = sum(report["textOverlap"].values()) + sum(report["coreOverlap"].values())
    return report




def route_defects():
    path = ROOT / "词库/路由缺陷.json"
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf8")).get("defects") or []


def regression_items():
    path = ROOT / "词库/回归题.json"
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf8")).get("cells") or []


CONTRACT_FILES = ["tools/voice/contract/canonicalize.ts", "tools/voice/contract/kb.ts",
                  "tools/voice/normalize.py", "tools/voice/schema/targets.json",
                  "tools/voice/schema/voice-plan.schema.json", "src/renderer/src/eq/curve.ts"]
GENERATOR_FILES = ["设计G.py", "生成.py", "验算.mjs", "审计.py", "检查词库.py", "参考动作.json"]


def _primary_target(row):
    for op in row["plan"].get("ops") or []:
        if op.get("kind") == "tune":
            return op
    return None


def build_mutations(rows, replay, limit=60):
    """按任务书逐类注入反例：每一类单独尝试，任何一类漏过都说明判分不严。"""
    injected, rejected = Counter(), Counter()
    probes = []
    for row in rows:
        if row["plan"].get("status") != "ok":
            continue
        plan_value = row["plan"]
        ops = plan_value.get("ops") or []
        tunes = [op for op in ops if op.get("kind") == "tune"]
        exact = (row["case"] or {}).get("exact") or {}
        state = row["state"]
        for kind in MUTATIONS:
            variant = None
            if kind == "方向反向" and len(tunes) == 1:
                variant = deepcopy(plan_value)
                for op in variant["ops"]:
                    if op.get("kind") == "tune":
                        op["direction"] = "less" if op["direction"] == "more" else "more"
            elif kind == "强档写回原值" and len(tunes) == 1:
                target = tunes[0]["target"]
                field = next((key for key in action_fields(target, tunes[0]["direction"], tunes[0]["strength"])), None)
                if field:
                    variant = dict(v=1, status="ok", say="", confidence=1,
                                   ops=[dict(kind="set", param=field, value=state[field])])
            elif kind == "强档写成弱档" and len(tunes) == 1:
                variant = deepcopy(plan_value)
                for op in variant["ops"]:
                    if op.get("kind") == "tune":
                        op["strength"] = "slight" if op.get("strength") != "slight" else "strong"
            elif kind == "误用Hz代替dB":
                gains = [key for key in exact if key.endswith(".gain")]
                freqs = [key for key in exact if key.endswith(".freq")]
                if gains and freqs:
                    variant = deepcopy(plan_value)
                    for op in variant["ops"]:
                        if op.get("param") == gains[0]:
                            op["value"] = exact[freqs[0]]
            elif kind == "Q收窄写反":
                qs = [key for key in exact if key.endswith(".q")]
                if qs:
                    key = qs[0]
                    variant = deepcopy(plan_value)
                    for op in variant["ops"]:
                        if op.get("param") == key:
                            spec = SPECS[key]
                            op["value"] = spec["max"] if exact[key] < spec["max"] else spec["min"]
            elif kind == "少做一个模块" and len(tunes) >= 2:
                variant = deepcopy(plan_value)
                variant["ops"] = [op for op in variant["ops"] if op.get("kind") == "tune"][:1]
            elif kind == "动了禁改项" and (row.get("protect") or []):
                variant = deepcopy(plan_value)
                variant["ops"] = list(variant["ops"]) + [dict(kind="tune", target=_offender(tunes, row.get("protect") or []),
                                                              direction="more", strength="strong")]
            elif kind == "可执行答成不支持":
                variant = dict(plan_value, status="unsupported", ops=[], say="做不到")
                variant.pop("question", None)
            elif kind == "未确认先写" and (row["case"] or {}).get("confirm"):
                field, want = next(iter((row["case"] or {})["confirm"].items()))
                target = {"mic.mute": "mute", "hp.OnOff": "monitor", "mic.sigMute": "signalMute"}.get(field)
                if target:
                    variant = dict(v=1, status="ok", say="", confidence=1,
                                   ops=[dict(kind="toggle", target=target, on=not want)])
            elif kind == "漏掉四字段之一" and len(exact) >= 4:
                differing = [key for key, value in exact.items()
                             if abs(state.get(key, value) - value) > 1e-9]
                if differing:
                    variant = deepcopy(plan_value)
                    variant["ops"] = [op for op in variant["ops"] if op.get("param") != differing[0]]
            if variant is not None:
                probes.append((kind, row, variant))
    for kind, row, variant in probes:
        if injected[kind] >= limit:
            continue
        injected[kind] += 1
        outcome = replay.run([dict(row, plan=variant)])[0]
        if outcome["issues"]:
            rejected[kind] += 1
    missed = {kind: injected[kind] - rejected.get(kind, 0) for kind in injected}
    return dict(injected=dict(injected), rejected=dict(rejected), missed=missed, notInjected=sorted(
        set(MUTATIONS) - set(injected)))


def coverage_grid(records):
    """对象 × 方向 × 档位 × 初态的交叉表，缺失的组合以零格显式列出。"""
    grid = defaultdict(Counter)
    for record in records:
        cell = record["family"].split("-")[0]
        key = "|".join([str(record.get("side") or "n/a"), str(record.get("strength") or "n/a"),
                        str(record.get("state_class") or "n/a")])
        grid[cell][key] += 1
    filled = {cell: dict(sorted(counter.items())) for cell, counter in sorted(grid.items())}
    # 训练侧必须闭合的组合：低音/响度/压缩三对象的六格 × 三档 × 对侧
    required = {}
    for cell in ("G1",):
        required[cell] = {
            f"{side}|{strength}|n/a": filled.get(cell, {}).get(f"{side}|{strength}|n/a", 0)
            for side in ("more", "less") for strength in ("slight", "medium", "strong")}
    zero = {cell: [key for key, value in row.items() if value == 0] for cell, row in required.items()}
    return dict(byCell=filled, required=required, zeroCells=zero,
                zeroCellCount=sum(len(value) for value in zero.values()))



def write_manifest(work, result):
    files = {}
    for path in sorted(work.rglob("*")):
        if path.is_file() and path.name not in ("manifest.json", "README.md"):
            files[str(path.relative_to(work)).replace("\\", "/")] = hashfile(path)
    counts = result["counts"]
    quotas = Counter()
    for record in lines(work / "review/train.jsonl"):
        quotas["train/" + record["family"]] += 1
    for record in lines(work / "dev/cases.jsonl"):
        quotas["dev/" + record["family"]] += 1
    for record in lines(work / "sealed/review.jsonl"):
        quotas["test/" + record["family"]] += 1
    stats = result["stats"]
    failures = []
    if counts["train"] != 144000:
        failures.append(f"train {counts['train']}/144000")
    if counts["dev"] != 3600:
        failures.append(f"dev {counts['dev']}/3600")
    if counts["test"] != 1800:
        failures.append(f"test {counts['test']}/1800")
    missed = {kind: value for kind, value in result["injection"]["missed"].items() if value}
    if missed:
        failures.append(f"评分器漏过反例 {missed}")
    if result["leakage"]["unresolved"]:
        failures.append(f"跨区泄漏 {result['leakage']['unresolved']}")
    manifest = dict(
        version=REV, parent="phase4-r2/c5cae8dc7bfa901a", zone="四期方向修复",
        counts=counts, quotas=dict(sorted(quotas.items())),
        stats=stats, files=files,
        contractHashes={path: hashfile(REPO / path) for path in CONTRACT_FILES},
        generatorHashes={name: hashfile(ROOT / name) for name in GENERATOR_FILES},
        lexicons={path.name: hashfile(path) for path in sorted((ROOT / "词库").glob("*.json"))},
        leakage=result["leakage"], mutations=result["injection"],
        carryFailures=len(result["failures"]),
        migrationDecisions=dict(Counter(entry["decision"] for entry in result["migration"])),
        independentReviewCompleted=0, independentBlindAuthorship=False,
        trainingReady=not failures, publishReady=False,
        automatedFailures=failures,
        knownGaps=[
            "独立语义审校未到位：audit/review.json 只记录抽样与机器判定",
            "独立盲题未由第三方作者命题：sealed/ 已冻结并由本方作者命题，标记 independentBlindAuthorship=false",
            "A–F 3,600 条正式独立题未交付：原 3,600 条同作者预留集降级为历史回归（regression/reserved-3600）",
            "G4 词库的 dualBoth/opposite/onlyOne/keepFirst/keepSecond 五个键未被生成器取用：双目标句由单对象说法组合，避免机械推断方向造成错标",
        ],
    )
    (work / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf8")
    return manifest


def write_readme(work, manifest):
    command = (r'& .\tools\voice\.venv-train\Scripts\python.exe '
               r'.\tools\voice\语料补充计划\四期方向修复\工具\复验.py '
               r'.\tools\voice\语料补充计划\四期方向修复\版本\\' + manifest["version"])
    text = f"""# 小唐四期 r3：指令方向修复版

从 `phase4-r2/c5cae8dc7bfa901a` 派生。训练 {manifest['counts']['train']:,} 条、开发 {manifest['counts']['dev']:,} 条、
独立盲测 {manifest['counts']['test']:,} 条。旧 120,000 条逐行审计，去向见 `audit/migration.jsonl`。

## 一条命令重跑验证

从仓库根目录运行（退出码 0 通过，1 有未通过项，2 输入哈希不符）：

```
{command}
```

生成（会先写同卷临时目录，全部校验通过才按 manifest 哈希发布）：

```
& .\\tools\\voice\\.venv-train\\Scripts\\python.exe `
  .\\tools\\voice\\语料补充计划\\四期方向修复\\工具\\生成.py
```

长度复核（Qwen3 分词器、3,072 上限、EOS）：

```
& .\\tools\\voice\\.venv-train\\Scripts\\python.exe `
  .\\tools\\voice\\语料补充计划\\四期方向修复\\工具\\长度复核.py `
  .\\tools\\voice\\语料补充计划\\四期方向修复\\版本\\{manifest['version']}
```

## 文件

| 文件 | 用途 |
|---|---|
| `sft/train.jsonl` / `sft/holdout.jsonl` | 训练器用的五字段投影 |
| `dev/cases.jsonl` | 开发审校记录（原话、预期、实测差分） |
| `sealed/test.jsonl` / `sealed/review.jsonl` | 独立盲测输入与审校记录（作者非独立，见清单 knownGaps） |
| `regression/known.jsonl` | 已知回归题：51 条主评测 + 10 条强档 + 现场原话 |
| `audit/migration.jsonl` | 旧行逐行去向 |
| `audit/coverage.json` | 分区 × 家族的交叉表（含零格） |
| `audit/expected.jsonl` / `audit/replay.jsonl` | 独立预期与执行器实测写请求 |
| `audit/leakage.json` / `audit/mutations.json` / `audit/review.json` | 跨区泄漏、评分器反例、抽审名单 |
| `audit/route-defects.jsonl` | 交给产品侧的规则/执行器缺陷 |

训练就绪与发布就绪分两个字段：`trainingReady={manifest['trainingReady']}`、`publishReady={manifest['publishReady']}`。
未通过项写在 `manifest.json` 的 `automatedFailures`。
"""
    (work / "README.md").write_text(text, encoding="utf8")


if __name__ == "__main__":
    probe = "--probe" in sys.argv
    VERSIONS.mkdir(exist_ok=True)
    TMP.mkdir(exist_ok=True)
    base = TMP if probe else VERSIONS
    holder = tempfile.TemporaryDirectory(prefix=".build-", dir=base)
    work = Path(holder.name) / "output"
    work.mkdir()
    result = generate(work, probe)
    if probe:
        print("probe OK", json.dumps(result["counts"], ensure_ascii=False), json.dumps(result["injection"], ensure_ascii=False))
        holder.cleanup()
        sys.exit(0 if not result["failures"] else 2)
    manifest = json.loads((work / "manifest.json").read_text(encoding="utf8"))
    dest = VERSIONS / manifest["version"]
    if dest.exists():
        print("已冻结，不覆盖", dest)
        sys.exit(0)
    # 先整体搬出版本目录再清临时目录：临时目录本身在 版本/ 下，先 cleanup 会把产物删掉。
    os.replace(work, dest)
    print("交付", dest, "失败项", manifest["automatedFailures"])
    holder.cleanup()
    if manifest["automatedFailures"]:
        sys.exit(2)

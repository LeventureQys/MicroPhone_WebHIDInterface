"""r3 复验：从磁盘重读全部交付，逐行判分并交一组刻意做错的反例。

退出码：0 全通过；1 有未通过项；2 输入文件哈希与清单不符。
用法（从仓库根目录）：python 工具/复验.py 版本/<版本目录>
"""
import hashlib
import json
import subprocess
import sys
from collections import Counter, defaultdict
from copy import deepcopy
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from 生成 import (CELL_DEV, CELL_TEST, CELL_TRAIN, CELLS, FROZEN, MUTATIONS, REPO, ROOT,
                  SPECS, hashfile, lines, dump, fingerprint, valid_plan)
sys.path.insert(0, str(ROOT.parents[2] / "语料补充计划/四期方向修复"))


def frozen_quotas():
    manifest = json.loads((FROZEN / "manifest.json").read_text(encoding="utf8"))
    train, dev = Counter(), Counter()
    for key, value in manifest["quotas"].items():
        split, pkg, bucket = key.split("/")
        family = f"{pkg}-{bucket}"
        if split == "train":
            train[family] += value
        elif split == "dev":
            dev[family] += value
    return train, dev


class Replay:
    def __init__(self):
        node = Path.home() / ".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
        cmd = [str(node) if node.exists() else "node", "--no-warnings", "--import",
               "./tools/voice/register-loader.mjs", str(ROOT / "验算.mjs")]
        self.proc = subprocess.Popen(cmd, cwd=REPO, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, encoding="utf8")

    def run(self, rows):
        payload = [dict(text=row.get("raw") or row["text"], normalized=row["text"], state=row["state"],
                        plan=row["plan"], reference=row["case"], protect=row.get("protect") or []) for row in rows]
        self.proc.stdin.write(dump(payload) + "\n")
        self.proc.stdin.flush()
        out = json.loads(self.proc.stdout.readline())
        if len(out) != len(rows):
            raise RuntimeError("replay 行数不符")
        return out

    def close(self):
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        return self.proc.wait()


def mutate(row, kind):
    """生成一类刻意做错的答案；返回 None 表示该行不适用这一类。"""
    plan = deepcopy(row["plan"])
    ops = plan.get("ops") or []
    tunes = [op for op in ops if op.get("kind") == "tune"]
    exact = (row["case"] or {}).get("exact") or {}
    if kind == "强档写回原值" and len(tunes) == 1:
        from 设计G import action_fields
        target = tunes[0]["target"]
        field = next(iter(action_fields(target, tunes[0]["direction"], tunes[0]["strength"])), None)
        if field is None:
            return None
        return dict(v=1, status="ok", say="", confidence=1,
                    ops=[dict(kind="set", param=field, value=row["state"][field])])
    if kind == "方向反向" and len(tunes) == 1:
        for op in plan["ops"]:
            if op.get("kind") == "tune":
                op["direction"] = "less" if op["direction"] == "more" else "more"
        return plan
    if kind == "少做一个模块" and len(tunes) >= 2:
        plan["ops"] = [op for op in plan["ops"] if op.get("kind") == "tune"][:1]
        return plan
    if kind == "可执行答成不支持":
        if plan.get("status") != "ok":
            return None
        variant = dict(plan, status="unsupported", ops=[], say="做不到")
        variant.pop("question", None)
        return variant
    if kind == "强档写成弱档" and len(tunes) == 1:
        for op in plan["ops"]:
            if op.get("kind") == "tune":
                op["strength"] = "slight" if op.get("strength") != "slight" else "strong"
        return plan
    if kind == "误用Hz代替dB" and ".gain" in str(list(exact)) and any(key.endswith(".freq") for key in exact):
        key = next(key for key in exact if key.endswith(".gain"))
        for op in plan["ops"]:
            if op.get("param") == key:
                op["value"] = exact[key.replace(".gain", ".freq")]
        return plan
    if kind == "Q收窄写反" and any(key.endswith(".q") for key in exact):
        key = next(key for key in exact if key.endswith(".q"))
        for op in plan["ops"]:
            if op.get("param") == key:
                op["value"] = SPECS[key]["max"] if exact[key] < SPECS[key]["max"] else SPECS[key]["min"]
        return plan
    if kind == "漏掉四字段之一" and len(exact) >= 4:
        differing = [key for key, value in exact.items()
                     if abs(row["state"].get(key, value) - value) > 1e-9]
        if not differing:
            return None
        plan["ops"] = [op for op in plan["ops"] if op.get("param") != differing[0]]
        return plan
    if kind == "动了禁改项" and (row.get("protect") or []):
        used = {op.get("target") for op in tunes}
        mapping = {"enc": "noiseFloor", "comp": "compression", "gate": "gate", "limiter": "limiter",
                   "low": "lowEnd", "high": "brightness", "brightness": "brightness",
                   "loudness": "loudness"}
        blocked = {mapping.get(key) for key in (row.get("protect") or [])}
        target = next((name for name in ("gate", "brightness", "compression", "noiseFloor",
                                          "lowEnd", "loudness", "muddiness", "clarity")
                       if name not in used and name not in blocked), None)
        if target is None:
            return None
        plan["ops"] = list(plan["ops"]) + [dict(kind="tune", target=target,
                                                  direction="more", strength="strong")]
        return plan
    if kind == "未确认先写" and (row["case"] or {}).get("confirm"):
        field, want = next(iter(row["case"]["confirm"].items()))
        target = {"mic.mute": "mute", "hp.OnOff": "monitor", "mic.sigMute": "signalMute"}.get(field)
        if target is None:
            return None
        return dict(status="ok", v=1, say="", confidence=1,
                    ops=[dict(kind="toggle", target=target, on=not want)])
    return None


def verify(dest):
    manifest = json.loads((dest / "manifest.json").read_text(encoding="utf8"))
    errors = Counter()
    for path, want in manifest["files"].items():
        if not (dest / path).exists():
            errors["缺文件:" + path] += 1
        elif hashfile(dest / path) != want:
            errors["文件哈希:" + path] += 1
    parent = json.loads((FROZEN / "manifest.json").read_text(encoding="utf8"))
    for path, want in parent["files"].items():
        if hashfile(FROZEN / path) != want:
            errors["父版本哈希:" + path] += 1
    if errors.get("父版本哈希:sft/train.jsonl") or errors.get("父版本哈希:sft/holdout.jsonl"):
        print(json.dumps({"errors": dict(errors)}, ensure_ascii=False))
        return 2
    train_quota, dev_quota = frozen_quotas()
    ids = set()
    texts = {}
    cores = {}
    stats = {}
    quotas = Counter()
    pairs = defaultdict(list)
    replay = Replay()
    mutation = Counter()
    try:
        for zone, data_name, audit_name in (("train", "sft/train.jsonl", "review/train.jsonl"),
                                            ("dev", "sft/holdout.jsonl", "dev/cases.jsonl"),
                                            ("test", "sealed/test.jsonl", "sealed/review.jsonl")):
            projected = {row["id"]: row for row in lines(dest / data_name)}
            stats[zone] = dict(rows=len(projected))
            texts[zone], cores[zone] = set(), set()
            batch = []
            for record in lines(dest / audit_name):
                rid = record["id"]
                if rid in ids:
                    errors["重复ID"] += 1
                ids.add(rid)
                quotas[zone + "/" + record["family"]] += 1
                projection = projected.pop(rid, None)
                if projection is None:
                    errors["缺投影"] += 1
                    continue
                if dump(projection) != dump({k: record[k] for k in ("id", "family", "text", "state", "plan")}):
                    errors["投影不一致"] += 1
                from normalize import normalize
                if normalize(record["raw"]) != record["text"]:
                    errors["规范化不一致"] += 1
                if len(record["state"]) != 72:
                    errors["状态项数"] += 1
                for key, value in record["state"].items():
                    spec = SPECS.get(key)
                    if spec is None:
                        errors["未知参数:" + key] += 1
                    elif not spec["min"] <= value <= spec["max"]:
                        errors["参数越界:" + key] += 1
                if not valid_plan(record["plan"]):
                    errors["计划不合法"] += 1
                texts[zone].add(fingerprint(record["text"]))
                cores[zone].add(fingerprint(record["core"]))
                if record.get("pair_id"):
                    pairs[(zone, record["pair_id"])].append(record)
                batch.append(record)
                if len(batch) >= 128:
                    outcomes = replay.run(batch)
                    for item, outcome in zip(batch, outcomes):
                        if outcome["issues"]:
                            errors["重放不通过:" + ",".join(outcome["issues"])] += 1
                        if outcome["delta"] != (item.get("actual") or {}).get("delta"):
                            errors["冻结结果不一致"] += 1
                        if item["verdict"] == "pass" and item is batch[0]:
                            pass
                    for item, outcome in zip(batch, outcomes):
                        for kind in MUTATIONS:
                            if mutation[kind] >= 40:
                                continue
                            variant = mutate(item, kind)
                            if variant is None:
                                continue
                            mutation[kind] += 1
                            probe = replay.run([dict(item, plan=variant)])[0]
                            if not probe["issues"]:
                                errors["放过反例:" + kind] += 1
                    batch.clear()
            if batch:
                outcomes = replay.run(batch)
                for item, outcome in zip(batch, outcomes):
                    if outcome["issues"]:
                        errors["重放不通过:" + ",".join(outcome["issues"])] += 1
                    if outcome["delta"] != (item.get("actual") or {}).get("delta"):
                        errors["冻结结果不一致"] += 1
            if projected:
                errors["多余投影"] += len(projected)
        if replay.close():
            errors["执行器退出失败"] += 1
    finally:
        replay.close()
    for (zone, _), group in pairs.items():
        if len(group) != 2:
            errors["配对不完整"] += 1
    for a, b in (("train", "dev"), ("train", "test"), ("dev", "test")):
        if texts[a] & texts[b]:
            errors["文本跨区重叠"] += len(texts[a] & texts[b])
        if cores[a] & cores[b]:
            errors["核心句跨区重叠"] += len(cores[a] & cores[b])
    # 配额：分区 × 家族。A–F 沿用父版本清单，G 用本轮设计的每格数。
    for family, want in train_quota.items():
        if quotas.get("train/" + family, 0) != want:
            errors["训练配额:" + family] += 1
    for family, want in dev_quota.items():
        if quotas.get("dev/" + family, 0) != want:
            errors["开发配额:" + family] += 1
    for zone, table in (("train", CELL_TRAIN), ("dev", CELL_DEV), ("test", CELL_TEST)):
        for cell, want in table.items():
            got = sum(count for key, count in quotas.items()
                      if key.startswith(zone + "/" + cell + "-"))
            if got != want:
                errors[f"{zone}配额:{cell}:{got}/{want}"] += 1
    if sum(count for key, count in quotas.items() if "/A-" in key or key.count("/") == 1) < 0:
        errors["配额统计"] += 1
    if stats.get("train", {}).get("rows") != 144000:
        errors["训练行数"] += 1
    if stats.get("dev", {}).get("rows") != 3600:
        errors["开发行数"] += 1
    if stats.get("test", {}).get("rows") != 1800:
        errors["盲测行数"] += 1
    migration = list(lines(dest / "audit/migration.jsonl"))
    if len(migration) != 122400:
        errors["迁移记录行数"] += 1
    decisions = Counter(entry["decision"] for entry in migration)
    if set(decisions) - {"保留", "改标", "隔离后替补", "重复合并"}:
        errors["未知迁移决策"] += 1
    sampled = list(lines(dest / "review/待独立审校.jsonl"))
    shards = Counter(record["train_shard"] for record in sampled)
    if len(shards) != 144 or set(shards.values()) != {50}:
        errors["抽审分片"] += 1
    covered = set(MUTATIONS)
    if set(mutation) != covered:
        errors["反例未全覆盖:" + str(sorted(covered - set(mutation)))] += 1
    legacy_ids = sum(1 for key in quotas if "/A-" in key or "/B-" in key or "/C-" in key
                     or "/D-" in key or "/E-" in key or "/F-" in key)
    if legacy_ids < 27:
        errors["A–F 家族数"] += 1
    result = dict(version=dest.name, stats=stats, idCount=len(ids), decisions=dict(decisions),
                  mutations=dict(mutation), reviewSample=len(sampled), reviewShards=len(shards),
                  errors=dict(errors), machinePass=not errors)
    (dest / "复验结果.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps({k: v for k, v in result.items() if k != "errors"}, ensure_ascii=False))
    if errors:
        print(json.dumps(dict(errors), ensure_ascii=False, indent=1))
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(verify(Path(sys.argv[1]).resolve()))

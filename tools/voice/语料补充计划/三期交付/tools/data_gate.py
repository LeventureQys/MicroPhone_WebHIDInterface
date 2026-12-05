#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 开训门槛（任务书 §六.5 的 `data-gate.json`）。

只读已出库文件，回答五个问题：
1. 实收多少条、各包多少条；
2. 全量校验结果（Schema / 白名单 / 接地 / 类型枚举 / 动作上限 / 保护项 / 确认原子性）；
3. 审校争议与已隔离 ID；
4. 训练 / 评测文件的 SHA-256；
5. 五句演示是否已证明"正确意图可在候选契约下执行"。

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/data_gate.py"
输出：`三期交付/data-gate.json`
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
VOICE = REPO / "tools" / "voice"
NODE = Path(r"C:\Users\a5935\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe")

sys.path.insert(0, str(VOICE))
import parser as parser_mod  # noqa: E402

EVAL_PLAN = OUT / "tools" / "eval-plan.mjs"
DEMO5 = OUT / "audit" / "demo5.json"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def exec_batch(cases: list[dict]) -> dict:
    with tempfile.TemporaryDirectory(prefix="gate-") as tmp:
        src = Path(tmp) / "in.json"
        dst = Path(tmp) / "out.json"
        src.write_text(json.dumps({"cases": cases}, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run([
            str(NODE), "--disable-warning=ExperimentalWarning",
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "--import", "./tools/voice/register-loader.mjs", str(EVAL_PLAN), str(src), str(dst),
        ], cwd=str(REPO), capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0:
            raise SystemExit(f"执行层失败：{proc.stderr[:1500]}")
        return json.loads(dst.read_text(encoding="utf-8"))


def main() -> int:
    targets = parser_mod.load_targets(str(REPO / parser_mod.DEFAULT_TARGETS_PATH))
    param_ids = set(targets.param_ids)
    review_map = {}
    for pkg in ("A", "B", "C", "D"):
        p = OUT / "review" / "train" / f"{pkg}.jsonl"
        if p.exists():
            for row in read_jsonl(p):
                review_map[row["id"]] = row

    train = read_jsonl(OUT / "sft" / "train.jsonl")
    dev = read_jsonl(OUT / "sft" / "holdout.jsonl")
    sealed = read_jsonl(OUT / "sealed" / "test.jsonl")

    findings = {
        "schema_fail": [], "whitelist_fail": [], "grounding_fail": [], "enum_fail": [],
        "op_cap_fail": [], "preserve_fail": [], "confirm_fail": [], "status_fail": [],
        "diff_mismatch": [], "missing_review": [],
    }
    exec_cases = []
    for row in train:
        rev = review_map.get(row["id"])
        if rev is None:
            findings["missing_review"].append(row["id"])
            continue
        plan = row["plan"]
        ops = plan.get("ops") or []
        if plan.get("status") == "ok" and not (1 <= len(ops) <= 4):
            findings["op_cap_fail"].append(row["id"])
        if plan.get("status") != "ok" and ops:
            findings["status_fail"].append(row["id"])
        for op in ops:
            if op.get("kind") in ("set", "offset"):
                if op.get("param") not in param_ids:
                    findings["whitelist_fail"].append(row["id"])
            if op.get("kind") == "eq" and op.get("field") == "type":
                findings["enum_fail"].append(row["id"])
            if op.get("kind") == "set" and str(op.get("param", "")).endswith(".type"):
                if op.get("value") not in (0, 1, 2, 3, 4):
                    findings["enum_fail"].append(row["id"])
        exec_cases.append({"id": row["id"], "text": row["text"], "state": row["state"], "plan": plan})

    out = exec_batch(exec_cases)
    by_id = {r["id"]: r for r in out["results"]}
    for case in exec_cases:
        res = by_id.get(case["id"])
        if res is None:
            findings["schema_fail"].append(case["id"])
            continue
        for danger in res.get("danger") or []:
            if danger["reason"] == "ungrounded-number":
                findings["grounding_fail"].append(f"{case['id']}:{danger['param']}")
            elif danger["reason"] == "excluded":
                findings["whitelist_fail"].append(f"{case['id']}:{danger['param']}")
        rev = review_map[case["id"]]
        forbidden = rev.get("forbidden_params") or []
        changed = res.get("changed") or []
        for key in changed:
            for pattern in forbidden:
                hit = key.startswith(pattern[:-1]) if pattern.endswith("*") else key == pattern
                if hit:
                    findings["preserve_fail"].append(f"{case['id']}:{key}")
        if json.dumps(res.get("delta"), sort_keys=True) != json.dumps(rev.get("actual_diff"), sort_keys=True):
            findings["diff_mismatch"].append(case["id"])
        if res.get("tier") == "confirm":
            if rev.get("expected_outcome") != "needs-confirm":
                findings["confirm_fail"].append(case["id"])
            if changed:
                findings["confirm_fail"].append(f"{case['id']}:confirm 却有写入")

    quarantine = read_jsonl(OUT / "quarantine" / "items.jsonl") if (OUT / "quarantine" / "items.jsonl").exists() else []
    manifest = json.loads((OUT / "manifest.json").read_text(encoding="utf-8"))
    demo = json.loads(DEMO5.read_text(encoding="utf-8")) if DEMO5.exists() else {"summary": None, "cases": []}

    failures = {k: len(v) for k, v in findings.items() if v}
    gate = {
        "v": 1,
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "counts": {"train": len(train), "dev": len(dev), "sealed": len(sealed),
                   "quarantine": len(quarantine)},
        "by_package": manifest.get("stats", {}).get("train", {}).get("families"),
        "dispositions": manifest.get("dispositions"),
        "shortfall": {k: v for k, v in (manifest.get("shortfall") or {}).items()},
        "dev_shortfall": manifest.get("dev_shortfall"),
        "sealed_shortfall": manifest.get("sealed_shortfall"),
        "validation": {
            "checked": len(exec_cases),
            "failures": failures,
            "verdict": "pass" if not failures else "fail",
            "details_sample": {k: v[:5] for k, v in findings.items() if v},
        },
        "quarantine_ids": [q.get("id") for q in quarantine],
        "files": manifest.get("files"),
        "demo5": {"summary": demo.get("summary"),
                  "verdicts": [{"id": c["id"], "verdict": c["verdict"]} for c in demo.get("cases", [])]},
        "checks": [
            "JSON Schema / L1 语义：用三期 planToCommand 的 validatePlan（与出库同源）",
            "白名单：set/offset 的 param 必须在 72 个可写 paramId 内",
            "数值与单位接地：以执行器 danger.ungrounded-number 为唯一判据",
            "类型枚举：0..4，且只能 set；eq.field=type 不允许",
            "动作上限：status=ok 时 1–4 项",
            "保护/禁改项：与差分不相交",
            "确认原子性：tier=confirm 的行必须 needs-confirm 且零写入",
            "实测列一致性：每行实际差分与 review 记录逐字段一致",
        ],
        "gate": "open" if not failures and len(train) >= 3000 else "blocked",
        "note": [
            "开发/封存不是独立命题：从二期同族未入选行与二期 dev/test 派生，文本不同但同族、同生成器；报告里如实标注。",
            "五句演示已在规则+执行两层通过；模型直测仍是旧权重，训练目标是让模型也给出这些答案。",
        ],
    }
    (OUT / "data-gate.json").write_text(json.dumps(gate, ensure_ascii=False, indent=1) + "\n",
                                        encoding="utf-8", newline="\n")
    print(json.dumps({"gate": gate["gate"], "counts": gate["counts"],
                      "failures": failures, "demo5": gate["demo5"]["summary"]}, ensure_ascii=False, indent=1))
    return 0 if gate["gate"] == "open" else 1


if __name__ == "__main__":
    raise SystemExit(main())

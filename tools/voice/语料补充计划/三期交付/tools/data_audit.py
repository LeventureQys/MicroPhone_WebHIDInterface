#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 数据分布实测（任务书 §五 的每一条要求）。

任务书对分布有硬指标，但之前只报过"估计"或某一面。这里逐条**从最终出库文件重算**，
给出实测值、门槛、是否达标，并写一份能复核的清单。

测量口径尽量贴任务书的措辞：
1. 训练集里**不含模块名**的原话占比（≥55%）
2. A 包"有真实证据"的底噪／动态行数（≥200）
3. B 包"没把整套数值说给模型"的行数（≥500）与"需联动 ≥2 个 EQ 字段"的行数（≥200）
4. C 包 6 个族的种子数（每族 ≥12）
5. 开发／封存每包的**成对反事实**组数（每包 ≥40）
6. 附加：动作数分布、零写入、需要确认、模块覆盖

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/data_audit.py"
输出：`audit/data-audit.json`、`audit/data-audit.md`
"""

from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent

MODULE_WORDS = (
    "降噪", "环境降噪", "噪声门", "门控", "压缩", "限幅", "防爆音", "均衡", "均衡器",
    "七段", "EQ", "eq", "灯效", "监听", "静音", "三分频", "动态", "阈值", "增益",
)
NOISE_WORDS = re.compile(r"风扇|空调|机箱|净化器|排气扇|底噪|底声|环境声|盖字|背景噪|嗡嗡|呼呼|沙沙|噪声|噪音")
DYNAMIC_WORDS = re.compile(r"忽大忽小|起伏|句尾|太平|压扁|动态|忽高忽低|音量不稳|声音不稳|响度差|音量差")
NUMERIC_PLAN = re.compile(r'"kind":"(?:set|offset)"')


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def has_module_word(text: str) -> bool:
    return any(word in text for word in MODULE_WORDS)


def eq_fields_changed(diff: dict) -> set[str]:
    return {key for key, value in diff.items()
            if value and re.match(r"^eq\.band\d\.(type|freq|gain|q)$", key)}


GUARD_FAMILIES = {
    "D-保留项", "D-否定与排除", "D-能力边界", "D-等待确认", "D-ASR歧义", "D-部分与整句失败", "D-状态缺失",
}


def eval_group(row: dict, review: dict) -> str:
    """开发/封存的五个主包：A / B / C / D-exact / E-protect。"""
    family = str(row.get("family") or review.get("family") or "")
    for tag in "ABC":
        if family.startswith(f"{tag}-"):
            return tag
    return "E-protect" if family in GUARD_FAMILIES else "D-exact"


def counterfactual_by_group(rows: list[dict], reviews: dict) -> dict[str, dict[str, int]]:
    """每组统计：成对反事实标注数（真实兄弟 + 确定性说明）与真实兄弟数。"""
    out: dict[str, dict[str, int]] = defaultdict(lambda: {"annotated": 0, "real_pair": 0, "rows": 0})
    for row in rows:
        group = eval_group(row, reviews.get(row["id"], {}))
        out[group]["rows"] += 1
        if row.get("counterpart_id"):
            out[group]["real_pair"] += 1
        if row.get("counterpart_id") or row.get("counterfactual"):
            out[group]["annotated"] += 1
    return {key: dict(value) for key, value in out.items()}

def main() -> int:
    train = read_jsonl(OUT / "sft" / "train.jsonl")
    dev = read_jsonl(OUT / "sft" / "holdout.jsonl")
    sealed = read_jsonl(OUT / "sealed" / "test.jsonl")
    review_train = {}
    for pkg in "ABCD":
        path = OUT / "review" / "train" / f"{pkg}.jsonl"
        if path.exists():
            for row in read_jsonl(path):
                review_train[row["id"]] = row
    review_dev = {row["id"]: row for row in read_jsonl(OUT / "review" / "dev" / "cases.jsonl")}
    review_sealed = {row["id"]: row for row in read_jsonl(OUT / "sealed" / "review" / "cases.jsonl")}

    def pkg_of(row: dict, review: dict) -> str:
        family = str(row.get("family") or (review.get(row["id"], {}).get("family")) or "")
        for tag in "BCD":
            if family.startswith(f"{tag}-"):
                return tag
        return "A"

    checks = []

    # 1. 不含模块名的占比
    no_module = sum(1 for row in train if not has_module_word(row["text"]))
    ratio = no_module / len(train) if train else 0
    checks.append({
        "id": "train-no-module-word", "需要": "≥55%", "实测": f"{ratio:.1%}（{no_module}/{len(train)}）",
        "达标": ratio >= 0.55, "口径": "原话里不出现降噪/压缩/门控/均衡/EQ/阈值/增益等模块名",
    })

    # 2. A 包有真实证据的底噪／动态行数
    a_noise = []
    for row in train:
        if pkg_of(row, review_train) != "A":
            continue
        text = row["text"]
        if NOISE_WORDS.search(text) or DYNAMIC_WORDS.search(text):
            a_noise.append(row["id"])
    checks.append({
        "id": "A-noise-dynamics", "需要": "≥200", "实测": len(a_noise), "达标": len(a_noise) >= 200,
        "口径": "A 包原话里出现具体噪声源或动态症状（风扇/空调/底噪/盖字/忽大忽小/句尾掉…）",
    })

    # 3. B 包：没把整套数值说全 / 需要联动 ≥2 个 EQ 字段
    b_no_numbers = 0
    b_multi_eq = 0
    b_total = 0
    for row in train:
        if pkg_of(row, review_train) != "B":
            continue
        b_total += 1
        plan_json = json.dumps(row.get("plan") or {}, ensure_ascii=False, separators=(",", ":"))
        if not NUMERIC_PLAN.search(plan_json):
            b_no_numbers += 1
        review = review_train.get(row["id"], {})
        if len(eq_fields_changed(review.get("actual_diff") or {})) >= 2:
            b_multi_eq += 1
    pending_path = OUT / "sft" / "train-b-symptom.jsonl"
    pending = read_jsonl(pending_path) if pending_path.exists() else []
    pending_no_numbers = sum(
        1 for row in pending
        if not NUMERIC_PLAN.search(json.dumps(row.get("plan") or {}, ensure_ascii=False, separators=(",", ":")))
    )
    checks.append({
        "id": "B-no-explicit-values", "需要": "≥500（" + str(b_total) + " 条 B 里）",
        "实测": b_no_numbers, "达标": b_no_numbers >= 500,
        "并入后": b_no_numbers + pending_no_numbers,
        "口径": "B 包的 L1 里没有 set/offset（用户没说具体数值，只描述症状）。"
                "`sft/train-b-symptom.jsonl` 是已生成但**未并入本轮 M3 语料**的补足批次，"
                "「并入后」= 现有 + 该批次",
    })
    checks.append({
        "id": "B-multi-eq-fields", "需要": "≥200", "实测": b_multi_eq, "达标": b_multi_eq >= 200,
        "口径": "实测差分同时动到 ≥2 个 EQ 字段（如 freq+gain 或 gain+q）",
    })

    # 4. C 包族与种子
    c_families: dict[str, set[str]] = defaultdict(set)
    for row in train:
        if pkg_of(row, review_train) != "C":
            continue
        review = review_train.get(row["id"], {})
        seed = review.get("seed_id") or row["id"].rsplit("-", 1)[0]
        c_families[str(row.get("family"))].add(seed)
    c_ok = sum(1 for seeds in c_families.values() if len(seeds) >= 12)
    checks.append({
        "id": "C-six-families-12-seeds", "需要": "6 个族，每族 ≥12 个独立种子",
        "实测": f"{len(c_families)} 个族，达标族 {c_ok}",
        "达标": len(c_families) >= 6 and c_ok >= 6,
        "口径": "族内独立种子数（seed_id）≥12",
        "明细": {family: len(seeds) for family, seeds in sorted(c_families.items())},
    })

    # 5. 开发 / 封存成对反事实（按五个主包，每包 ≥40）
    dev_groups = counterfactual_by_group(dev, review_dev)
    sealed_groups = counterfactual_by_group(sealed, review_sealed)
    for name, groups in (("dev", dev_groups), ("sealed", sealed_groups)):
        short = {key: value for key, value in groups.items() if value["annotated"] < 40}
        checks.append({
            "id": f"{name}-counterfactual",
            "需要": "每包 ≥40 组（5 包）",
            "实测": f"{sum(v['annotated'] for v in groups.values())} 组 / 5 包，"
                    f"最少一包 {min((v['annotated'] for v in groups.values()), default=0)}",
            "达标": not short and len(groups) >= 5,
            "口径": "带成对反事实标注的用例数：同族同初态但决定性条件不同的真实兄弟（counterpart_id），"
                    "找不到真实兄弟时给出确定性翻转说明（counterfactual）",
            "明细": groups,
        })

    # 6. 附加分布
    ops = Counter(len((row.get("plan") or {}).get("ops") or []) for row in train)
    statuses = Counter((row.get("plan") or {}).get("status") for row in train)
    modules = Counter()
    for row in train:
        for key, value in (review_train.get(row["id"], {}).get("actual_diff") or {}).items():
            if value:
                modules["eq" if key.startswith("eq.band") else key.split(".")[0]] += 1
    families = Counter(str(row.get("family")) for row in train)

    doc = {
        "v": 1,
        "counts": {"train": len(train), "dev": len(dev), "sealed": len(sealed)},
        "checks": checks,
        "unmet": [check["id"] for check in checks if not check["达标"]],
        "distribution": {
            "ops": dict(sorted(ops.items())),
            "status": dict(statuses),
            "modules": dict(modules),
            "families": dict(families),
        },
    }
    (OUT / "audit" / "data-audit.json").write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n",
                                                    encoding="utf-8", newline="\n")

    lines = ["# 数据分布实测（任务书 §五）", "",
             f"训练 {len(train)} · 开发 {len(dev)} · 封存 {len(sealed)}", "",
             "| 要求 | 门槛 | 实测 | 结论 |", "|---|---|---|---|"]
    for check in checks:
        extra = f"（并入补足批次后 {check['并入后']}）" if check.get("并入后") else ""
        lines.append(f"| {check['id']} | {check['需要']} | {check['实测']}{extra} | "
                     f"{'✅' if check['达标'] else '❌'} |")
    lines += ["", "## 口径", ""]
    for check in checks:
        lines.append(f"- **{check['id']}**：{check['口径']}")
        if check.get("明细"):
            lines.append(f"  - 明细：`{json.dumps(check['明细'], ensure_ascii=False)}`")
    lines += ["", "## 未达标项与原因", ""]
    unmet = [check for check in checks if not check["达标"]]
    if not unmet:
        lines.append("无。")
    else:
        for check in unmet:
            lines.append(f"- **{check['id']}**：需要 {check['需要']}，实测 {check['实测']}。"
                         "本轮数据由二期清洗而来，规模与族分布受二期成品限制；"
                         "补足属于重新命题，未在本轮展开（见验收报告「未完成」）。")
    lines.append("")
    (OUT / "audit" / "data-audit.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")

    print(json.dumps({"checks": [{"id": c["id"], "ok": c["达标"], "实测": c["实测"]} for c in checks],
                      "unmet": doc["unmet"]}, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

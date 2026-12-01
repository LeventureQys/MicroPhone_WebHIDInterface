"""批次结构验收：走项目自己的 schema 与白名单，再查重复。

判据见同目录 README「如何复核」。这里只做**结构与字面**检查，语义方向由审校者裁决；
差分断言由 `复核-展开.mjs` 用执行器核对。

用法（在仓库根目录或任意目录都行）：

    python "tools/voice/语料补充计划/批次/校验.py"

退出码 1 = 有问题；打印的问题行都带 `文件:行号`。
"""

from __future__ import annotations

import json
import re
import sqlite3
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
sys.path.insert(0, str(REPO / "tools" / "voice"))

import llm  # noqa: E402

STATES = {"出厂", "偏暗", "偏亮", "高频近上限", "低频近下限", "自定义动态"}
SPLITS = {"train", "dev", "test"}
REVIEWS = {"草稿", "待复核", "合格", "退回", "争议", "示范"}
SOURCES = {"合成", "授权去标识原话", "ASR 转写", "旧训练回放"}
EXPECT_KEYS = {"outcome", "delta", "only_changed", "unchanged"}
OUTCOMES = {"applied", "unchanged", "no-write"}

_NORM_RE = re.compile(r"[\s，。！？、,.!?；;：:「」“”\"'（）()～~…]+")
_EMOJI_RE = re.compile("[\U0001f300-\U0001faff\u2600-\u27bf\ufe0f]")


def norm(text: str) -> str:
    return _NORM_RE.sub("", text)


def load_rows() -> list[dict]:
    rows: list[dict] = []
    for path in sorted(HERE.glob("*.jsonl")):
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if line.strip():
                obj = json.loads(line)
                obj["_src"] = f"{path.name}:{lineno}"
                rows.append(obj)
    return rows


def known_texts() -> dict[str, str]:
    """既有语料 + 相对调音库的原话，用于精确查重。"""
    out: dict[str, str] = {}
    for rel in (
        "tools/voice/data/train.jsonl",
        "tools/voice/data/holdout.jsonl",
        "tools/voice/eval/challenge.zh.jsonl",
        "tools/voice/eval/tuning-holdout.zh.jsonl",
        "tools/voice/prompts/fewshot.zh.jsonl",
        "tools/voice/data/style-priors.zh.jsonl",
    ):
        path = REPO / rel
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            for text in [obj.get("text")] + list(obj.get("utterances") or []):
                if isinstance(text, str) and text.strip():
                    out.setdefault(norm(text), rel)
    db = REPO / "tools/voice/data/relative-tuning.sqlite"
    if db.exists():
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        for (text,) in con.execute("select utterance from requests"):
            out.setdefault(norm(text), "tools/voice/data/relative-tuning.sqlite")
        con.close()
    return out


def main() -> int:
    schema = json.loads((REPO / "tools/voice/schema/voice-plan.schema.json").read_text(encoding="utf-8"))
    whitelist = llm.load_whitelist(REPO / "tools/voice/schema/targets.json")
    rows = load_rows()
    problems: list[str] = []
    seen_ids: dict[str, str] = {}

    for row in rows:
        src = row["_src"]
        plan = row["plan"]
        for err in llm.schema_errors(plan, schema):
            problems.append(f"{src} schema：{err}")
        checked, notes = llm.validate_plan(plan, whitelist=whitelist)
        if checked is None:
            problems.append(f"{src} validate_plan：{notes}")
        elif checked != plan:
            problems.append(f"{src} validate_plan 会改写该计划：{notes}")

        if row["id"] in seen_ids:
            problems.append(f"{src} ID 重复（另见 {seen_ids[row['id']]}）")
        seen_ids[row["id"]] = src
        if row["split"] not in SPLITS:
            problems.append(f"{src} split 非法：{row['split']}")
        if row["source_type"] not in SOURCES:
            problems.append(f"{src} source_type 非法：{row['source_type']}")
        if row["review"] not in REVIEWS:
            problems.append(f"{src} review 非法：{row['review']}")
        if not row["id"].startswith(f"{row['batch']}-"):
            problems.append(f"{src} id 未以「包号-分区-批号-序号」开头：{row['id']}")
        if f"-{row['split']}-" not in row["batch"]:
            problems.append(f"{src} batch 未带分区：{row['batch']} / {row['split']}")
        if not row["seed_id"].startswith(row["batch"].split("-")[0]):
            problems.append(f"{src} seed_id 未带包号前缀：{row['seed_id']}")
        if row["state_ref"] not in STATES:
            problems.append(f"{src} 起点不在只读 states.name 内：{row['state_ref']}")
        if not isinstance(row["state_patch"], dict) or not isinstance(row["missing"], list):
            problems.append(f"{src} state_patch / missing 类型不对")
        if set(row.get("expect", {})) - EXPECT_KEYS:
            problems.append(f"{src} expect 出现未约定字段")
        expect = row.get("expect", {})
        if expect.get("outcome") not in OUTCOMES:
            problems.append(f"{src} outcome 非法：{expect.get('outcome')}")
        if sorted(expect.get("delta", {})) != sorted(expect.get("only_changed", [])):
            problems.append(f"{src} delta 与 only_changed 不一致")
        if expect.get("outcome") != "applied" and expect.get("only_changed"):
            problems.append(f"{src} 非 applied 却有变更项")
        for key in expect.get("unchanged", {}):
            if key in expect.get("delta", {}):
                problems.append(f"{src} 保护项同时出现在 delta：{key}")
        if len(expect.get("only_changed", [])) > 4:
            problems.append(f"{src} 变更项超过 4 个")
        for field in ("forbid", "evidence", "rationale"):
            if not row.get(field):
                problems.append(f"{src} {field} 为空")
        for item in row.get("evidence", []):
            rel = item.split("#")[0]
            if not (REPO / rel).exists():
                problems.append(f"{src} 证据路径不存在：{rel}")
        say = plan.get("say", "")
        if len(say) > 30:
            problems.append(f"{src} say 超过 30 字")
        if _EMOJI_RE.search(say) or _EMOJI_RE.search(plan.get("question", "")):
            problems.append(f"{src} say/question 含 emoji")
        if plan["status"] == "clarify":
            question = plan.get("question", "")
            if not 1 <= len(question) <= 20:
                problems.append(f"{src} question 长度非法：{question!r}")
            if say != "":
                problems.append(f"{src} clarify 的 say 必须为空")
        elif "question" in plan:
            problems.append(f"{src} 非 clarify 带了 question")

    known = known_texts()
    ours: dict[str, str] = {}
    for row in rows:
        key = norm(row["text"])
        if key in known:
            problems.append(f"{row['_src']} 与既有语料重复：{row['text']}（命中 {known[key]}）")
        if key in ours:
            problems.append(f"{row['_src']} 与本批重复：{row['text']}（另见 {ours[key]}）")
        ours[key] = row["_src"]
    for key, src in ours.items():
        for other, other_src in ours.items():
            if key != other and key in other:
                problems.append(f"{src} 的原话是 {other_src} 的子串：{key}")

    by_batch: dict[str, list[dict]] = {}
    for row in rows:
        by_batch.setdefault(row["batch"], []).append(row)
    print(f"批次行数：{len(rows)}（{len(by_batch)} 个包）")
    for batch, group in by_batch.items():
        print(
            f"  {batch}: {len(group)} 行 / {len({r['seed_id'] for r in group})} 个种子 / "
            f"status {dict(Counter(r['plan']['status'] for r in group))} / "
            f"review {dict(Counter(r['review'] for r in group))}"
        )
    print("\n=== 校验结论 ===")
    if problems:
        print("\n".join(problems))
        return 1
    print(f"全部通过：{len(rows)} 行；schema + validate_plan + 字段 + 查重均无问题")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

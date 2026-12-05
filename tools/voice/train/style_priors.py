"""Load curated speech and sound-style priors as ordinary LoRA training rows."""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
VOICE_DIR = REPO_ROOT / "tools" / "voice"
DEFAULT_STYLE_PRIORS = VOICE_DIR / "data" / "style-priors.zh.jsonl"

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.voice.llm import load_whitelist, schema_errors, validate_plan
from tools.voice.normalize import normalize


def utterance_key(text: str) -> str:
    text = normalize(unicodedata.normalize("NFKC", text))
    # Only preserve signs and decimal dots in numbers so -3 and 3 stay distinct.
    text = re.sub(r"[+-](?!\s*\d)|(?<!\d)\.|\.(?!\d)", "", text)
    return "".join(char for char in text if char in "+-." or char.isalnum())


def load_style_priors(path: Path, existing_texts: dict[str, str]) -> list[dict[str, Any]]:
    """Fail on overlaps with training and evaluation data before adding any variants."""
    schema = json.loads((VOICE_DIR / "schema" / "voice-plan.schema.json").read_text(encoding="utf-8"))
    whitelist = load_whitelist()
    seen = {utterance_key(text): source for text, source in existing_texts.items()}
    families: set[str] = set()
    rows: list[dict[str, Any]] = []
    for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        location = f"{path}:{line_number}"
        try:
            group = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ValueError(f"{location} 不是有效 JSON：{exc.msg}") from exc
        family = group.get("id") if isinstance(group, dict) else None
        if (
            not isinstance(family, str)
            or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", family)
            or family in families
        ):
            raise ValueError(f"{location} 缺少有效且唯一的家族 id")
        families.add(family)
        location += f" ({family})"

        plan = group.get("plan")
        problems = schema_errors(plan, schema)
        checked, notes = validate_plan(plan, whitelist=whitelist)
        if problems or checked is None or notes:
            raise ValueError(f"{location} 的计划不符合 VoicePlan：{'；'.join(problems + notes)}")
        targets = [op["target"] for op in checked["ops"] if op["kind"] == "tune"]
        if len(targets) != len(set(targets)) or any(op["kind"] == "set" for op in checked["ops"]):
            raise ValueError(f"{location} 的听感样本不能重复调同一目标或直接指定绝对值")

        utterances = group.get("utterances")
        if not isinstance(utterances, list) or not utterances:
            raise ValueError(f"{location} 缺少口语样本")
        for index, text in enumerate(utterances, 1):
            key = utterance_key(text) if isinstance(text, str) else ""
            if not key:
                raise ValueError(f"{location} 的第 {index} 条口语为空")
            if key in seen:
                raise ValueError(f"{location} 的口语“{text}”已出现在 {seen[key]}")
            seen[key] = location
            rows.append({
                "id": f"style-{family}-{index:02d}",
                "family": family,
                "text": normalize(text),
                "plan": checked,
            })
    if not rows:
        raise ValueError(f"{path} 没有可用于微调的样本")
    return rows

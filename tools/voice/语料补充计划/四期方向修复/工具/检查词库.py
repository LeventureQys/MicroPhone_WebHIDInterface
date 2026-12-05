"""G 包词库的机械校验。

词库只放「说法」，不放状态、数值和计划：状态、档位后缀、数值和计划由 设计G.py 按格子生成，
再由执行器（验算.mjs）判分。本校验器只回答四个问题：

1. 结构对不对（对象键齐全、条数够、长度合规、单分句、无数字、无尾标点）；
2. 说法是否唯一（同一句被两个维度主张，等于给模型两个答案 → 失败）；
3. 规范化是否改坏语义（normalize 会把汉字数词改成数字，「一半」→「1半」这种要拦）；
4. 是否直接复用旧包词库（不失败，但会提示，G 包要求新说法）。

运行：python 检查词库.py 工具/词库/G1.json …   或   python 检查词库.py --all
退出码 0 通过，1 不通过。
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VOICE = ROOT.parents[1]
sys.path.insert(0, str(VOICE))
from normalize import normalize  # noqa: E402

LIB = ROOT / "工具/词库"
OLD = ROOT.parent / "四期交付/工具/词库"
DIGIT = re.compile(r"[0-9０-９]")
BAD_TAIL = re.compile(r"[。，、；：！？,.;:!?]$")
# normalize 会把汉字数词改成阿拉伯数字；这些形状说明原句被改坏了
MANGLED = [r"1半", r"万1", r"千1", r"百1", r"1会儿", r"1定要", r"1致", r"1律", r"1共",
           r"1样", r"1起", r"1边", r"1同", r"1并", r"1味", r"1向"]
G1_OBJECTS = ["lowEnd", "loudness", "compression"]
G2_OBJECTS = ["brightness", "warmth", "muddiness", "clarity", "sibilance", "harshness",
              "noiseFloor", "gate", "limiter"]
DIRECTIONS = ["more", "less"]
PHRASE_CELLS = {
    "G3": ["presetOnly", "immediate", "atLimit", "beforeLimit", "middleValue",
           "switchOn", "switchOff", "holdValue", "idempotent", "stateNeutral"],
    "G4": ["dualBoth", "onlyOne", "opposite", "shouldAsk", "keepFirst", "keepSecond"],
    "G5": ["fourField", "gainOnly", "freqOnly", "qOnly", "typeOnly", "broad", "narrowHint", "typeWords"],
    "G6": ["forbid", "consult", "unclear", "confirm", "capability", "noChange", "waitConfirm", "idempotent"],
}
MIN_DEMAND = 8
MIN_DEFECT = 6
MIN_KEEP = 4
MIN_PHRASE = 8


def old_bank(seen):
    """旧包词库登记成「已占用」，同说法再用会提示。"""
    for path in sorted(OLD.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf8"))
        for key, clauses in (data.get("symptom") or {}).items():
            for clause in clauses:
                seen.setdefault(normalize(clause), f"旧库{path.stem}:{key}")


def check_clause(text, where, seen, file_issues, warnings):
    if not isinstance(text, str):
        file_issues.append(f"{where}: 不是字符串 {text!r}")
        return
    if text != text.strip():
        file_issues.append(f"{where}: 首尾有空白 {text!r}")
    if not 3 <= len(text) <= 32:
        file_issues.append(f"{where}: 长度 {len(text)} 越界（3..32）{text!r}")
    if BAD_TAIL.search(text):
        file_issues.append(f"{where}: 结尾不要标点 {text!r}")
    if DIGIT.search(text):
        file_issues.append(f"{where}: 说法里不要写数字，数值由生成器注入 {text!r}")
    if any(mark in text for mark in "，,。；;：:"):
        file_issues.append(f"{where}: 一条说法只写一个分句 {text!r}")
    normalized = normalize(text)
    for pattern in MANGLED:
        if re.search(pattern, normalized):
            file_issues.append(f"{where}: 规范化后语义受损 {text!r} -> {normalized!r}")
    owner = seen.get(normalized)
    if owner and owner != where:
        if owner.startswith("旧库"):
            warnings.append(f"{where}: 与 {owner} 同说法（建议换新说法）{text!r}")
        else:
            file_issues.append(f"{where}: 与 {owner} 撞说法 {text!r}")
    seen.setdefault(normalized, where)


def check_bank(path, seen):
    issues, warnings, counts = [], [], {}
    data = json.loads(path.read_text(encoding="utf8"))
    cell = data.get("cell")
    if cell not in ("G1", "G2", *PHRASE_CELLS):
        return [f"cell 非法：{cell!r}"], warnings, counts
    if cell in ("G1", "G2"):
        want = G1_OBJECTS if cell == "G1" else G2_OBJECTS
        objects = data.get("objects") or {}
        extra = sorted(set(objects) - set(want))
        missing = sorted(set(want) - set(objects))
        if extra:
            issues.append(f"objects 出现未知键 {extra}，允许的是 {sorted(want)}")
        if not objects:
            issues.append("objects 为空")
        for name in missing:
            warnings.append(f"objects 缺 {name}（分片交付时允许，合并时补齐）")
        for name in want:
            if name not in objects:
                continue
            obj = objects.get(name) or {}
            for kind, minimum in (("demand", MIN_DEMAND), ("defect", MIN_DEFECT)):
                for direction in DIRECTIONS:
                    key = f"{name}/{kind}/{direction}"
                    items = (obj.get(kind) or {}).get(direction)
                    if not isinstance(items, list):
                        issues.append(f"{key} 缺失或不是数组")
                        continue
                    counts[key] = len(items)
                    if len(items) < minimum:
                        issues.append(f"{key} 只有 {len(items)} 条，至少 {minimum}")
                    for text in items:
                        check_clause(text, key, seen, issues, warnings)
            keep = obj.get("keep")
            if not isinstance(keep, list) or len(keep) < MIN_KEEP:
                issues.append(f"{name}/keep 至少 {MIN_KEEP} 条保护说法")
            else:
                counts[f"{name}/keep"] = len(keep)
                for text in keep:
                    check_clause(text, f"{name}/keep", seen, issues, warnings)
    else:
        phrases = data.get("phrases") or {}
        for key in PHRASE_CELLS[cell]:
            items = phrases.get(key)
            if not isinstance(items, list):
                issues.append(f"phrases/{key} 缺失或不是数组")
                continue
            counts[key] = len(items)
            if len(items) < MIN_PHRASE:
                issues.append(f"phrases/{key} 只有 {len(items)} 条，至少 {MIN_PHRASE}")
            for text in items:
                check_clause(text, key, seen, issues, warnings)
    return issues, warnings, counts


def main(argv):
    targets = sorted(LIB.glob("G*.json")) if "--all" in argv else [Path(a) for a in argv[1:] if not a.startswith("--")]
    if not targets:
        print("usage: python 检查词库.py 工具/词库/G1.json | --all", file=sys.stderr)
        return 2
    seen, warnings, ok, summary = {}, [], True, {}
    old_bank(seen)
    for path in targets:
        if not path.exists():
            print(f"缺少文件 {path}", file=sys.stderr)
            ok = False
            continue
        issues, warns, counts = check_bank(path, seen)
        warnings.extend(warns)
        summary[path.name] = dict(ok=not issues, clauses=sum(counts.values()), cells=len(counts))
        print(f"== {path.name} 条数 {sum(counts.values())} 格子 {len(counts)} 重复提示 {len(warns)}")
        for warning in warns[:8]:
            print("  warn", warning)
        for issue in issues[:60]:
            print("  ERROR", issue)
        if len(issues) > 60:
            print(f"  ... 另有 {len(issues)-60} 条")
        ok = ok and not issues
    print(json.dumps(summary, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))

#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 词表方向修正的**核验**脚本（只读，不改任何文件）。

> 早期版本直接改 `tools/voice/lexicons/zh.json`。**这是错的**：那是 `kb.ts` 的生成物，
> `emit.mjs --check` 会立刻报不一致，下次 emit 还会把改动覆盖掉。
> 修正已经放进契约源 `tools/voice/contract/kb.ts`（warmth / clarity / noiseFloor / loudness
> 四个维度的 aliases 与 directionWord），本脚本改成核验生成结果。

核验六条方向语义，全部通过才算修好：

1. `warmth.more` 含「薄/单薄/别那么薄/干」——缺陷类要加厚
2. `warmth.less` 不再含「薄/单薄/干」
3. `clarity.more` 含「发虚/不清楚/人声太靠后」
4. `clarity.less` 改为「人声太靠前/太突出/太顶」
5. `noiseFloor.less` 含「风扇底声/底声/风扇盖字/盖字」
6. `loudness.less` 不再有裸「轻一点」

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/patch_lexicon.py"
输出：`三期交付/audit/lexicon-diff.md`（记录 + 核验结果）；不一致时退出码 1。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
LEXICON = REPO / "tools" / "voice" / "lexicons" / "zh.json"

EXPECT = [
    ("warmth.more", "more", ["薄", "单薄", "别那么薄", "干"], True,
     "缺陷类词进增加方向：『别那么薄』要加厚"),
    ("warmth.less", "less", ["薄", "单薄", "干"], False,
     "减少方向不再收缺陷类词"),
    ("clarity.more", "more", ["发虚", "不清楚", "人声太靠后"], True,
     "『人声不清楚』是要更清楚"),
    ("clarity.less", "less", ["人声太靠前", "太突出", "太顶"], True,
     "减少方向只留真正的『过量』"),
    ("noiseFloor.less", "less", ["风扇底声", "底声", "风扇盖字", "盖字"], True,
     "DEMO-2/3 的原话用词要归到底噪"),
    ("loudness.less", "less", ["轻一点"], False,
     "裸『轻一点』会把『风扇底声也轻一点』抢成降响度"),
]


def patterns(doc: dict) -> dict[str, list[str]]:
    out = {}
    for item in doc["entries"]:
        key = f"{item['target']}.{item['direction']}"
        out.setdefault(key, []).extend(str(item["pattern"]).split("|"))
    return out


def main() -> int:
    doc = json.loads(LEXICON.read_text(encoding="utf-8"))
    pats = patterns(doc)
    rows = []
    failures = []
    for key, side, words, should_contain, why in EXPECT:
        pool = pats.get(key, [])
        for word in words:
            present = word in pool
            ok = present == should_contain
            rows.append({"entry": key, "word": word, "should_contain": should_contain,
                         "present": present, "ok": ok, "why": why})
            if not ok:
                failures.append(f"{key} 里『{word}』应{'存在' if should_contain else '不存在'}，实际{'存在' if present else '不存在'}")

    lines = ["# 词表方向修正：核验记录", "",
             f"目标文件：`{LEXICON.relative_to(REPO).as_posix()}`（**由 `contract/kb.ts` 生成**，不手改）",
             "", "## 改了哪里", "",
             "修正落在契约源 `tools/voice/contract/kb.ts` 的四个维度上（`aliases` / `directionWord`），",
             "再 `emit.mjs` 重新生成词表；`emit.mjs --check` 必须 4 个生成物全部 ok。", "",
             "| 条目 | 词 | 应存在 | 实际 | 结论 |", "|---|---|---|---|---|"]
    for r in rows:
        lines.append(f"| `{r['entry']}` | {r['word']} | {'是' if r['should_contain'] else '否'} | "
                     f"{'是' if r['present'] else '否'} | {'✅' if r['ok'] else '❌'} |")
    lines += ["", "## 方向口径", "",
              "形容词描述**当前状态**，动作方向指向**消除该状态**：", "",
              "- 缺陷类（薄／单薄／干／发虚／不清楚／人声太靠后）→ 增加对应属性",
              "- 过量类（闷／刺／糊／太靠前／太突出）→ 减少对应属性",
              "- 只有用户明确要「更冷／更薄」时才走 `warmth.less`", "",
              f"核验结果：**{'全部通过' if not failures else f'{len(failures)} 条不通过'}**"]
    if failures:
        lines += [""] + [f"- {f}" for f in failures]
    lines.append("")
    (OUT / "audit").mkdir(parents=True, exist_ok=True)
    (OUT / "audit" / "lexicon-diff.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")

    print(json.dumps({"ok": not failures, "checks": len(rows), "failures": failures}, ensure_ascii=False, indent=1))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())

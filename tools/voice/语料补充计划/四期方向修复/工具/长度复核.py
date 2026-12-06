"""训练与推理长度复核：生产提示词 + 72 项快照 + Qwen3 分词器 + 训练模板。

判据（任务书 §五「训练与推理长度」）：
1. 全量最大完整序列 ≤ 3,072，超限行必须为 0；
2. 监督答案含 EOS；分别统计超过 96 与 128 token 的行数与家族；
3. 用实际生产提示词与分词器哈希登记口径。

用法：python 工具/长度复核.py 版本/<版本目录>
"""
import argparse
import json
import os
import sys
from collections import Counter
from functools import lru_cache
from itertools import batched
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from 生成 import VOICE, WHITE, hashfile, lines  # noqa: E402

sys.path.insert(0, str(VOICE / "train"))
os.environ.setdefault("RAYON_NUM_THREADS", "4")
from qlora import compact_plan, CHAT_TEMPLATE_KWARGS  # noqa: E402
from llm import full_snapshot_line  # noqa: E402
from transformers import AutoTokenizer  # noqa: E402


def measure(dest, output=None, reserved=False):
    model = VOICE / "models/base-hf/Qwen3-1.7B"
    tokenizer = AutoTokenizer.from_pretrained(str(model), local_files_only=True)
    prompt_file = VOICE / "prompts/system.zh.txt"
    system = prompt_file.read_text(encoding="utf8")
    marker = "__CASE_CONTENT__"

    def render(user):
        return tokenizer.apply_chat_template(
            [{"role": "system", "content": system}, {"role": "user", "content": user}],
            tokenize=False, add_generation_prompt=True, **CHAT_TEMPLATE_KWARGS)

    head, tail = render(marker).split(marker)
    fixed, boundary, variable = head.rpartition("<|im_start|>")
    assert boundary
    base_ids = tokenizer.encode(fixed, add_special_tokens=False)

    @lru_cache(maxsize=40000)
    def answer_len(text):
        return len(tokenizer.encode(text + tokenizer.eos_token, add_special_tokens=False))

    stats = {}
    splits = {"train": "sft/train.jsonl", "holdout": "sft/holdout.jsonl"}
    if reserved:
        splits["reserved"] = "sealed/test.jsonl"
    for split, relative in splits.items():
        path = dest / relative
        maximum = 0
        over = Counter()
        over96 = Counter()
        over128 = Counter()
        histogram = Counter()
        rows = 0
        for chunk in batched(lines(path), 128):
            users = [full_snapshot_line(row["state"], WHITE.param_ids, row["text"]) + "\n" + row["text"] for row in chunk]
            texts = [boundary + variable + user + tail for user in users]
            lengths = tokenizer(texts, add_special_tokens=False, return_length=True)["length"]
            for row, dynamic in zip(chunk, lengths):
                answer = answer_len(compact_plan(row["plan"]))
                total = len(base_ids) + dynamic + answer
                maximum = max(maximum, total)
                histogram[answer] += 1
                if total > 3072:
                    over[row["family"]] += 1
                if answer > 96:
                    over96[row["family"]] += 1
                if answer > 128:
                    over128[row["family"]] += 1
                rows += 1
        stats[split] = dict(rows=rows, maxFullSequence=maximum, over3072=dict(over),
                            maxAnswerIncludingEOS=max(histogram), over96=dict(over96), over128=dict(over128))
        print(f"{split}: {rows} 条，最长 {maximum} token", flush=True)
    result = dict(stats=stats, prodPromptSHA256=hashfile(prompt_file),
                  tokenizerSHA256=hashfile(model / "tokenizer.json"),
                  snapshotFields=len(WHITE.param_ids))
    if output:
        result["candidateManifestSHA256"] = hashfile(dest / "manifest.json")
    output = output or dest / "长度复核.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps(result, ensure_ascii=False))
    return any(rollup["over3072"] for rollup in stats.values())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--reserved", action="store_true")
    args = parser.parse_args()
    sys.exit(measure(args.candidate.resolve(), args.output, args.reserved))

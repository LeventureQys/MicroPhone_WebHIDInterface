"""通过小唐正式文本入口、执行器和独立虚拟 M001，逐一核验全部 72 个字段。"""
import json
import sys
from prepare import OUT, VOICE, read, write

sys.path.insert(0, str(VOICE / "eval"))
from tuning import evaluate_pipeline

def main():
    specs = json.loads((VOICE / "schema/targets.json").read_text(encoding="utf-8"))["paramSpecs"]
    defaults = {key: spec["default"] for key, spec in specs.items()}
    assert len(defaults) == 72
    changes = {
        ("brightness", "less", "slight"): {6: -1, 7: -1.5},
        ("brightness", "more", "slight"): {6: 1, 7: 1.5},
        ("brightness", "less", "strong"): {6: -3, 7: -5},
        ("warmth", "more", "slight"): {3: 1.5, 7: -1},
        ("muddiness", "more", "slight"): {4: 1.5, 7: -1},
    }
    cases = []
    def add(row, start, deltas, status):
        expected = start.copy()
        for band, delta in deltas.items():
            expected[f"eq.band{band}.gain"] += delta
        cases.append(dict(id=f"device-{len(cases)}", text=row["text"], state=start, expectedState=expected, outcome=status))
    samples = read(OUT / "acceptance.jsonl")
    for row in samples:
        ops = row["plan"]["ops"]
        deltas = changes[(ops[0]["target"], ops[0]["direction"], ops[0]["strength"])] if ops else {}
        add(row, defaults, deltas, "applied" if ops else "rejected")
    # 历史日志只记录了第 4/7 段的原增益，其余字段用出厂快照补齐。
    historical = {**defaults, "eq.band4.gain": 1, "eq.band7.gain": 6.5}
    add(samples[0], historical, {6: -1, 7: -1.5}, "applied")
    for override in ({"eq.band6.freq": 125}, {"eq.band7.type": 3}):
        add(samples[2], {**defaults, **override}, {}, "rejected")
    # 已到下界的频段维持，下一个可调频段仍相对当前值移动。
    add(samples[0], {**defaults, "eq.band7.gain": specs["eq.band7.gain"]["min"]}, {6: -1}, "applied")
    write(OUT / "device-cases.jsonl", cases)
    result = evaluate_pipeline(None, OUT / "device-cases.jsonl")
    (OUT / "device-results.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    for row in result:
        if not row["exact"]:
            print(row)
    print(f"{sum(row['exact'] for row in result)}/{len(result)}，每例核对 {len(defaults)} 个字段")
    return 0 if all(row["exact"] for row in result) else 1

if __name__ == "__main__":
    sys.exit(main())

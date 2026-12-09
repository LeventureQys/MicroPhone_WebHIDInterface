#!/usr/bin/env python3
"""烤机日志分析：从 events.jsonl 里还原「什么时候开始变慢、什么时候彻底不应答」。

    python scripts/probes/burnin-analyze.py artifacts/burnin-run1

输出：
  1. 相位时间线（进入时刻、心跳统计、音频缓冲区增量）
  2. 心跳时延序列（每 20 s 聚合 p50/max），用来判断"先变慢后死"还是"突然死"
  3. 卡死点：第一次连续失败的时刻、当时在做哪个相位、音频是否同时停
"""

from __future__ import annotations

import json
import pathlib
import statistics
import sys


def load(path: pathlib.Path) -> list[dict]:
    entries = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return entries


def main() -> int:
    folder = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None
    if folder is None or not folder.is_dir():
        print("用法：python scripts/probes/burnin-analyze.py <artifacts/burnin-xxx>")
        return 1
    entries = load(folder / "events.jsonl")
    if not entries:
        print("events.jsonl 为空")
        return 1

    beats = [item for item in entries if item.get("kind") == "beat"]
    ok_beats = [item for item in beats if item.get("ok")]
    bad_beats = [item for item in beats if not item.get("ok")]

    print(f"# {folder.name}")
    print(f"\n事件 {len(entries)} 条，心跳 {len(beats)} 次（失败 {len(bad_beats)}）\n")

    # ---- 心跳时延曲线（20 s 一桶） ----
    print("## 心跳时延（20 s 聚合）\n")
    print("| 时刻 s | 心跳数 | p50 ms | max ms | 失败 |")
    print("| --- | --- | --- | --- | --- |")
    bucket: list[dict] = []
    bucket_start = None
    rows = []
    for beat in beats:
        if bucket_start is None:
            bucket_start = beat["elapsed"]
        if beat["elapsed"] - bucket_start >= 20 or beat is beats[-1]:
            latencies = [item["latencyMs"] for item in bucket if item.get("ok") and item.get("latencyMs") is not None]
            fails = len([item for item in bucket if not item.get("ok")])
            rows.append(
                {
                    "at": bucket_start,
                    "n": len(bucket),
                    "p50": round(statistics.median(latencies), 1) if latencies else None,
                    "max": round(max(latencies), 1) if latencies else None,
                    "fails": fails,
                }
            )
            bucket = []
            bucket_start = None
        bucket.append(beat)
    for row in rows:
        print(f"| {row['at']:.0f} | {row['n']} | {row['p50']} | {row['max']} | {row['fails']} |")

    # ---- 相位 ----
    print("\n## 相位\n")
    starts = [item for item in entries if item.get("kind") == "phase" and item.get("event") == "start"]
    ends = [item for item in entries if item.get("kind") == "phase" and item.get("event") == "end"]
    print("| 相位 | 开始 s | 结束 s | 请求 | 超时 | 时延 p50/p95/max | 音频 out/in | 判定 |")
    print("| --- | --- | --- | --- | --- | --- | --- | --- |")
    for index, start in enumerate(starts):
        end = ends[index] if index < len(ends) else None
        if end is None:
            print(f"| {start.get('id')} {start.get('name')} | {start['elapsed']:.0f} | 未结束 | - | - | - | - | 进行中 |")
            continue
        latency = end.get("latency") or {}
        audio = end.get("audio") or {}
        latency_text = (
            f"{latency.get('p50Ms', '-')}/{latency.get('p95Ms', '-')}/{latency.get('maxMs', '-')}" if latency.get("count") else "-"
        )
        audio_text = f"{audio.get('outCompletions', '-')}/{audio.get('inCompletions', '-')}"
        print(
            f"| {end.get('id')} | {start['elapsed']:.0f} | {end['elapsed']:.0f} | {end.get('requests')} | "
            f"{end.get('timeouts')} | {latency_text} | {audio_text} | {end.get('verdict')} |"
        )

    # ---- 卡死点 ----
    hangs = [item for item in entries if item.get("kind") == "hang"]
    print("\n## 卡死\n")
    if not hangs:
        print("全程无卡死。")
    for hang in hangs:
        print(f"- 相位 {hang.get('phase')}，相位内 {hang.get('at')} s，进程计时 {hang.get('elapsed')} s")
        print(f"  - 心跳判死：连续 {hang.get('consecutiveFails')} 次无应答，最后一次成功心跳后静默 {hang.get('lastOkSilentMs')} ms")
        print(f"  - 音频快照：{json.dumps(hang.get('audio'), ensure_ascii=False)}")
        print(f"  - 音频停流：{hang.get('audioStalled')}")
        print(f"  - 仍在 USB 总线：{hang.get('devicePresent')}")
        print(f"  - 恢复：{json.dumps(hang.get('recovery'), ensure_ascii=False)}")

    # ---- 死亡前 3 分钟的心跳 ----
    if bad_beats:
        first_bad_at = bad_beats[0]["elapsed"]
        window = [item for item in beats if first_bad_at - 180 <= item["elapsed"] <= first_bad_at]
        print(f"\n## 死亡前 3 分钟心跳（距首次失败 {first_bad_at:.0f} s）\n")
        print("| 时刻 s | ok | 时延 ms | 备注 |")
        print("| --- | --- | --- | --- |")
        for beat in window[-40:]:
            note = beat.get("reason") or ("consecutive=" + str(beat.get("consecutive")) if not beat.get("ok") else "")
            print(f"| {beat['elapsed']:.0f} | {'Y' if beat.get('ok') else 'N'} | {beat.get('latencyMs')} | {note} |")
    elif ok_beats:
        values = [item["latencyMs"] for item in ok_beats if item.get("latencyMs") is not None]
        ordered = sorted(values)
        print("\n## 心跳总览\n")
        print(
            f"min {ordered[0]:.1f} / p50 {statistics.median(ordered):.1f} / "
            f"p95 {ordered[int(len(ordered) * 0.95)]:.1f} / max {ordered[-1]:.1f} ms"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

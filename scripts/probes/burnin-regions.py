#!/usr/bin/env python3
"""追查第一轮卡死的触发条件：精确复刻 `real8-health.py` 的读序列。

    python scripts/probes/burnin-regions.py [--seconds=180] [--rate=1]

第一轮卡死的时间线是：`real8-health.py` 依次读 0x2000×118 → 0x1000×14 → 0x0000×62，
约一分半后第一次写请求超时，设备从此整机不应答（HID OUT 不收、音频两端不出数据、
USB 枚举仍正常）。而烤机矩阵只反复读 0x2000 预设区，几千次都没事。

所以嫌疑集中在「信息区/配置区读」或「三区连读」这两点。本探针按三段递进：
  1. 只读 0x1000×14（配置区）
  2. 只读 0x0000×62（信息区）
  3. 复刻 118 → 14 → 62 连读
任一段出现连续 3 次无应答就停下并记录现场。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import pathlib
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("burnin", ROOT / "scripts" / "probes" / "burnin-m001.py")
burnin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(burnin)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=float, default=60.0, help="每段时长")
    parser.add_argument("--rate", type=float, default=2.0, help="每秒请求数")
    parser.add_argument("--tag", default="regions")
    options = parser.parse_args()

    out_dir = ROOT / "artifacts" / f"burnin-{options.tag}"
    out_dir.mkdir(parents=True, exist_ok=True)
    jsonl = out_dir / "events.jsonl"
    jsonl.write_text("", encoding="utf-8")

    def record(kind: str, **payload) -> None:
        entry = {"ts": time.strftime("%H:%M:%S"), "kind": kind, **payload}
        with jsonl.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        print(f"[{entry['ts']}] {kind}: {json.dumps(payload, ensure_ascii=False)}", flush=True)

    targets = [
        item
        for item in burnin.hidwin.enumerate_hid()
        if item.get("vid") and int(item["vid"], 16) == burnin.VID and int(item["pid"], 16) == burnin.PID
    ]
    if not targets:
        record("error", detail="设备不在线")
        return 1
    device = burnin.hidwin.HidDevice(targets[0]["path"])
    link = burnin.Link(device)

    steps = [
        {"name": "config-14", "desc": "0x13 读 0x1000×14（配置区）", "spec": ("seq", 0x1000, 14)},
        {"name": "info-62", "desc": "0x13 读 0x0000×62（信息区）", "spec": ("seq", 0x0000, 62)},
        {"name": "triple", "desc": "118 → 14 → 62 连读（复刻 real8-health）", "spec": ("triple", 0, 0)},
    ]
    results = []
    for step in steps:
        record("step", event="start", name=step["name"], desc=step["desc"], seconds=options.seconds)
        started = time.perf_counter()
        deadline = started + options.seconds
        interval = 1.0 / options.rate
        next_tick = started
        ok = 0
        fails = 0
        consecutive = 0
        latencies: list[float] = []
        hang = None
        while time.perf_counter() < deadline:
            now = time.perf_counter()
            if now < next_tick:
                time.sleep(min(0.002, next_tick - now))
                continue
            next_tick += interval
            if step["spec"][0] == "seq":
                _, start, count = step["spec"]
                replies = [link.seq_read(start, count)]
            else:
                replies = [
                    link.seq_read(0x2000, 118),
                    link.seq_read(0x1000, 14),
                    link.seq_read(0x0000, 62),
                ]
            for reply in replies:
                if reply.get("ok"):
                    ok += 1
                    consecutive = 0
                    latencies.append(reply["latencyMs"])
                else:
                    fails += 1
                    consecutive += 1
                    record("fail", step=step["name"], reason=reply.get("reason"), sawFuncs=reply.get("sawFuncs"))
                    if consecutive >= 3:
                        hang = {"step": step["name"], "at": round(time.perf_counter() - started, 1)}
                        break
            if hang:
                break
        entry = {
            "name": step["name"],
            "desc": step["desc"],
            "ok": ok,
            "fails": fails,
            "elapsed": round(time.perf_counter() - started, 1),
            "latency": burnin.latency_stats(latencies),
            "hang": hang,
        }
        if hang:
            entry["devicePresent"] = burnin.device_present()
        results.append(entry)
        record("step", event="end", **entry)
        if hang:
            record("hang", **hang)
            break

    (out_dir / "summary.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    device.close()
    hung = [item for item in results if item.get("hang")]
    print(f"\n结论：{'出现无应答：' + hung[0]['name'] if hung else '三段全部通过，未复现无应答'}")
    return 2 if hung else 0


if __name__ == "__main__":
    raise SystemExit(main())

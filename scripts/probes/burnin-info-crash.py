#!/usr/bin/env python3
"""验证「读 0x0000 信息区会不会把设备打掉」。

    python scripts/probes/burnin-info-crash.py [--rounds=6]

现象（2026-12-09 实测）：烤机矩阵跑完后复测三区读序列，刚切到 `0x13` 读 `0x0000×62`
就收到 `ReadFile failed: 1167`（ERROR_DEVICE_NOT_CONNECTED）——设备直接从 USB 总线
消失，约 1–2 s 后自己重新枚举回来（不是需要拔插的那种永久卡死）。

本探针只做一件事：反复读信息区，记录每次是"正常返回"还是"设备掉线"，
掉线后等它重枚举再继续，最后给出复现率。每个 round 之间会先做一次 4 字小读确认设备在线。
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

INFO_START = 0x0000
INFO_WORDS = 62


def find_target(timeout_s: float = 15.0) -> dict | None:
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        targets = [
            item
            for item in burnin.hidwin.enumerate_hid()
            if item.get("vid") and int(item["vid"], 16) == burnin.VID and int(item["pid"], 16) == burnin.PID
        ]
        if targets:
            return targets[0]
        time.sleep(0.5)
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=6)
    parser.add_argument("--tag", default="info-crash")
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

    results = []
    for round_index in range(1, options.rounds + 1):
        target = find_target()
        if target is None:
            record("round", n=round_index, result="device-missing", detail="等了 15 s 设备仍未枚举")
            results.append({"round": round_index, "result": "device-missing"})
            continue
        device = burnin.hidwin.HidDevice(target["path"])
        link = burnin.Link(device)

        # 先确认活着
        alive = link.seq_read(burnin.PRESET_START, 4, retries=1)
        if not alive.get("ok"):
            record("round", n=round_index, result="not-alive", probe=alive.get("reason"))
            results.append({"round": round_index, "result": "not-alive"})
            device.close()
            time.sleep(1.0)
            continue

        started = time.perf_counter()
        reply = link.seq_read(INFO_START, INFO_WORDS, timeout_ms=800.0)
        elapsed = round((time.perf_counter() - started) * 1000.0, 1)
        if reply.get("ok"):
            words = reply.get("words") or []
            entry = {"round": round_index, "result": "ok", "ms": elapsed, "words": len(words)}
            record("round", **entry)
        else:
            reason = reply.get("reason")
            entry = {"round": round_index, "result": reason or "unknown", "ms": elapsed, "detail": reply.get("detail")}
            record("round", **entry)
            if reason == "device-gone":
                # 等它重新枚举，记录自己回来的时间
                back_started = time.perf_counter()
                back = find_target(20.0)
                entry["returnedAfterS"] = round(time.perf_counter() - back_started, 2) if back else None
                record("reenumerate", n=round_index, returnedAfterS=entry["returnedAfterS"])
        results.append(entry)
        device.close()
        time.sleep(1.0)

    summary = {
        "rounds": options.rounds,
        "ok": len([item for item in results if item.get("result") == "ok"]),
        "deviceGone": len([item for item in results if item.get("result") == "device-gone"]),
        "other": [item for item in results if item.get("result") not in ("ok", "device-gone")],
        "detail": results,
    }
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(
        f"\n读信息区 {summary['rounds']} 次：正常 {summary['ok']} 次，"
        f"设备掉线 {summary['deviceGone']} 次，其它 {len(summary['other'])} 次"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""零 HID 流量长跑：全开 + 录音/放音常开，跑完之后**关掉 HID 句柄，一个字节都不发**。

    python scripts/probes/burnin-audio-only.py --seconds=3600

目的：回答"是不是主机反复发消息把设备弄死的"。

设计要点：
  1. 开场用 HID 把全部模块打开并回读确认，然后 `device.close()` —— 之后主机侧对
     这台设备**没有任何参数帧**，连心跳都没有；
  2. 存活判据只剩音频：录音缓冲区是否还在完成。设备真挂时录音会先停（已实测两次）；
  3. 万一录音停了，**只在那一瞬间**开一次 HID 探针：HID 也应答 → 是主机音频抖动，
     重开音频接着跑；HID 也不答 → 设备真的挂了，记录现场并结束。

这样"有没有 HID 消息"就成了两个实验之间唯一的自变量。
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


def find_target() -> dict | None:
    for item in burnin.hidwin.enumerate_hid():
        if item.get("vid") and int(item["vid"], 16) == burnin.VID and int(item["pid"], 16) == burnin.PID:
            return item
    return None


def probe_once(timeout_ms: float = 500.0) -> dict:
    """唯一允许出现在长跑期间的 HID 流量：只在判定音频异常时敲一次。"""
    target = find_target()
    if target is None:
        return {"ok": False, "reason": "device-missing"}
    try:
        device = burnin.hidwin.HidDevice(target["path"])
    except Exception as error:  # noqa: BLE001
        return {"ok": False, "reason": f"open-failed: {error}"}
    try:
        link = burnin.Link(device)
        reply = link.seq_read(burnin.PRESET_START, 4, timeout_ms=timeout_ms, retries=0)
        return {"ok": bool(reply.get("ok")), "reason": reply.get("reason"), "latencyMs": reply.get("latencyMs")}
    finally:
        device.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=float, default=3600.0)
    parser.add_argument("--tag", default="audio-only")
    parser.add_argument("--no-enable", action="store_true", help="不改开关，保持设备当前状态")
    options = parser.parse_args()

    out_dir = ROOT / "artifacts" / f"burnin-{options.tag}"
    out_dir.mkdir(parents=True, exist_ok=True)
    jsonl = out_dir / "events.jsonl"
    jsonl.write_text("", encoding="utf-8")
    started = time.time()

    def record(kind: str, **payload) -> None:
        entry = {"ts": time.strftime("%H:%M:%S"), "elapsed": round(time.time() - started, 1), "kind": kind, **payload}
        with jsonl.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        print(f"[{entry['ts']}+{entry['elapsed']}s] {kind}: {json.dumps(payload, ensure_ascii=False)}", flush=True)

    # ---- 1. 用 HID 打开全部模块，然后彻底关掉句柄 -------------------------
    target = find_target()
    if target is None:
        record("error", detail="设备不在线")
        return 1
    device = burnin.hidwin.HidDevice(target["path"])
    link = burnin.Link(device)
    baseline = None
    if not options.no_enable:
        preset = link.seq_read(burnin.PRESET_START, burnin.PRESET_COUNT, timeout_ms=800.0, retries=2)
        if not preset.get("ok"):
            record("error", detail="预设区回读失败", reason=preset.get("reason"))
            device.close()
            return 1
        words = preset["words"]
        state = {name: words[addr - burnin.PRESET_START] for name, addr in burnin.ADDR.items() if burnin.PRESET_START <= addr < burnin.PRESET_START + burnin.PRESET_COUNT}
        for index, addr in enumerate(burnin.EQ_ENABLE_ADDRS):
            state[f"eq.enable{index}"] = words[addr - burnin.PRESET_START]
        extra = link.rand_read(list(burnin.RGB_COLOR_ADDRS) + list(burnin.ENC_DEBUG_ADDRS))
        baseline = {"state": state, "extra": {f"0x{addr:04X}": value for addr, value in (extra.get("words") or [])}}
        (out_dir / "snapshot-before.json").write_text(json.dumps(baseline, ensure_ascii=False, indent=1), encoding="utf-8")
        writes = [(burnin.ADDR[name], value) for name, value in burnin.ENABLE_WRITES if state.get(name) != value]
        writes += [(addr, 1) for index, addr in enumerate(burnin.EQ_ENABLE_ADDRS) if state.get(f"eq.enable{index}") != 1]
        if state.get("eq.mode") != burnin.EQ_MODE_PLAIN:
            writes.append((burnin.ADDR["eq.mode"], burnin.EQ_MODE_PLAIN))
        for addr, value in writes:
            reply = link.rand_write([(addr, value)], retries=1)
            record("enable", addr=f"0x{addr:04X}", value=value, ok=bool(reply.get("ok")), ack=reply.get("ack"))
            time.sleep(0.15)
        preset = link.seq_read(burnin.PRESET_START, burnin.PRESET_COUNT, timeout_ms=800.0, retries=2)
        record("enable-verify", state={name: preset["words"][addr - burnin.PRESET_START] for name, addr in burnin.ADDR.items() if burnin.PRESET_START <= addr < burnin.PRESET_START + burnin.PRESET_COUNT})
    device.close()
    record("hid-closed", detail="HID 句柄已关闭，之后不再发送任何参数帧")

    # ---- 2. 音频常开，之后只靠音频判活 -------------------------------------
    audio = burnin.AudioRig()
    deadline = time.time() + options.seconds
    audio_started = time.time()
    reconfigured = 0
    hang = None
    try:
        info = audio.open()
        if info.get("out") is None or info.get("in") is None:
            record("error", where="audio-open", detail="端点未就绪", info=info, errors=audio.errors)
            return 4
        audio.start()
        time.sleep(1.0)
        first = audio.snapshot()
        record("audio", event="ready", **info, snapshot=first)
        if first["inCompletions"] == 0:
            record("error", detail="录音缓冲区没有流动")
            audio.stop()
            return 4

        next_sample = time.time() + 60
        while time.time() < deadline:
            time.sleep(2.0)
            snapshot = audio.snapshot()
            if snapshot["inSilentMs"] is not None and snapshot["inSilentMs"] > 5000:
                # 录音停了：此刻才允许发一次 HID 探针，用来区分"设备挂了"和"主机音频抖了"
                probe = probe_once()
                record("audio-stall", snapshot=snapshot, probe=probe)
                if not probe["ok"]:
                    hang = {"at": round(time.time() - audio_started, 1), "snapshot": snapshot, "probe": probe}
                    break
                # HID 还活着 → 主机侧音频问题，重开音频继续
                audio.stop()
                audio.out = None
                audio.inn = None
                info = audio.open()
                audio.start()
                reconfigured += 1
                record("audio", event="restarted", n=reconfigured, info=info)
            if time.time() >= next_sample:
                next_sample = time.time() + 60
                record("progress", elapsed=round(time.time() - audio_started), audio=audio.snapshot())
    finally:
        audio.stop()

    # ---- 3. 收尾 -----------------------------------------------------------
    result = {
        "seconds": options.seconds,
        "elapsed": round(time.time() - audio_started, 1),
        "hidFrames": "0（开场配置完即关闭句柄）",
        "audioRestarts": reconfigured,
        "hang": hang,
        "verdict": "hang" if hang else "survived",
    }
    if hang:
        # 挂死后再确认一次设备是否还在总线上
        record("hang", **hang, devicePresent=burnin.device_present())
        result["devicePresent"] = burnin.device_present()
    else:
        # 存活：重开 HID 探一次，并还原参数
        probe = probe_once()
        result["finalProbe"] = probe
        record("final-probe", **probe)
        if probe["ok"] and baseline is not None:
            target = find_target()
            device = burnin.hidwin.HidDevice(target["path"])
            link = burnin.Link(device)
            writes = []
            current = link.seq_read(burnin.PRESET_START, burnin.PRESET_COUNT, retries=2)
            if current.get("ok"):
                words = current["words"]
                for name in [name for name, _ in burnin.ENABLE_WRITES] + [f"eq.enable{i}" for i in range(7)] + ["eq.mode"]:
                    want = baseline["state"].get(name)
                    if want is None:
                        continue
                    addr = burnin.ADDR[name] if name in burnin.ADDR else burnin.EQ_ENABLE_ADDRS[int(name.split("enable")[1])]
                    if words[addr - burnin.PRESET_START] != want:
                        writes.append((addr, name, want))
                for addr, name, want in writes:
                    reply = link.rand_write([(addr, want)], retries=1)
                    record("restore", name=name, value=want, ok=bool(reply.get("ok")), ack=reply.get("ack"))
                    time.sleep(0.15)
            result["restored"] = len(writes)
            device.close()
    (out_dir / "summary.json").write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return 2 if hang else 0


if __name__ == "__main__":
    raise SystemExit(main())

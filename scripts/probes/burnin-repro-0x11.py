#!/usr/bin/env python3
"""定位第二轮卡死的触发条件：是 `0x11` 连续写，还是"写那块寄存器"或其它。

    python scripts/probes/burnin-repro-0x11.py [--seconds=60] [--rate=0.5]

第二轮烤机在第 24 分钟、P7 相位（0.5 Hz `0x11` 连续写 7 段 EQ 使能，值不变，音频常开）
跑到第 39 s 时整机停摆：录音流先静默，1–7 s 内 HID OUT 也不再被消费。

已知对照（同一轮实测）：
  - `0x10` 单寄存器写同值：1 Hz 270 次 + 8 Hz 1530 次，全部零超时 → 单寄存器写安全
  - `0x12` / `0x13` 读：几千次，零超时 → 读路径安全

所以本探针按"最可能致命"到"对照"的顺序跑，一旦卡死就停：
  1. seq7  —— `0x11` 连续写 7 字（0x2027 起，复刻 P7）
  2. rand7 —— `0x10` 一次写 7 对（同一批寄存器、同值）→ 区分"功能码"与"寄存器"
  3. seq2  —— `0x11` 连续写 2 字 → 区分"多字"与"功能码本身"

判据与烤机一致：心跳连续 3 次无应答 = 卡死；卡死后打印现场并退出码 3（需拔插）。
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

EQ_START = 0x2027  # 7 段 enable 的连续地址
STEPS = [
    {"name": "seq7", "desc": "0x11 连续写 0x2027 起 7 字（复刻 P7）"},
    {"name": "rand7", "desc": "0x10 一次写 7 对（同一批寄存器、同值）"},
    {"name": "seq2", "desc": "0x11 连续写 0x2027 起 2 字"},
    {"name": "seq1", "desc": "0x11 连续写 0x2027 起 1 字（单字走 0x11）"},
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=float, default=60.0, help="每步时长")
    parser.add_argument("--rate", type=float, default=0.5, help="每秒写入次数")
    parser.add_argument("--no-audio", action="store_true", help="不打开录音/放音")
    parser.add_argument("--steps", type=str, default="", help="只跑这几步，逗号分隔，如 seq7")
    parser.add_argument("--reopen-every", type=float, default=0.0, help="每隔多少秒重开一次音频（0=不重开）")
    parser.add_argument("--tag", default="repro-0x11")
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

    # 先确认设备活着，并读出当前 7 段使能值（写同值 = 不调参数）
    probe = link.seq_read(burnin.PRESET_START, 4, retries=2)
    if not probe.get("ok"):
        record("error", detail="设备开机就无应答，先拔插", **probe)
        device.close()
        return 1
    preset = link.seq_read(burnin.PRESET_START, burnin.PRESET_COUNT, retries=2)
    if not preset.get("ok"):
        record("error", detail="预设区回读失败")
        device.close()
        return 1
    values = preset["words"]
    seq7 = [values[EQ_START - burnin.PRESET_START + index] for index in range(7)]
    record("setup", eqEnables=seq7)

    audio = burnin.AudioRig()
    audio_info = {}
    if not options.no_audio:
        try:
            audio_info = audio.open()
            # 端点没起来就直说：静默降级会让"音频是不是触发条件"这个结论完全失真
            if audio_info.get("out") is None or audio_info.get("in") is None:
                record("error", where="audio-open", detail="M001 音频端点未就绪", errors=audio.errors, info=audio_info)
                device.close()
                return 4
            audio.start()
            time.sleep(0.8)
            first = audio.snapshot()
            record("audio", event="ready", **audio_info, snapshot=first)
            if first["outCompletions"] == 0 or first["inCompletions"] == 0:
                record("error", where="audio-liveness", detail="音频缓冲区没有流动", snapshot=first)
                audio.stop()
                device.close()
                return 4
        except Exception as error:  # noqa: BLE001
            record("error", where="audio-open", detail=str(error))
            device.close()
            return 4

    class Recorder:
        """心跳线程要的 burn 接口：只用到 record 与 link。"""

        def __init__(self, link) -> None:
            self.link = link
            self.started = time.time()

        def record(self, kind: str, **payload) -> None:
            record(kind, **payload)

    recorder = Recorder(link)
    heartbeat = burnin.Heartbeat(recorder, interval=2.0, failures=3)
    heartbeat.start()

    results = []
    for step in STEPS:
        if options.steps and step["name"] not in options.steps:
            continue
        if heartbeat.hang is not None:
            break
        record("step", event="start", name=step["name"], desc=step["desc"], seconds=options.seconds, rate=options.rate)
        started = time.perf_counter()
        deadline = started + options.seconds
        interval = 1.0 / options.rate
        next_tick = started
        next_reopen = started + options.reopen_every if options.reopen_every > 0 else None
        reopens = 0
        ok = 0
        fails = 0
        latencies: list[float] = []
        while time.perf_counter() < deadline:
            if heartbeat.hang is not None:
                break
            # 重开音频：验证"停流再起流"本身是不是触发条件
            if next_reopen is not None and time.perf_counter() >= next_reopen:
                next_reopen = time.perf_counter() + options.reopen_every
                audio.stop()
                audio.out = None
                audio.inn = None
                try:
                    info = audio.open()
                    audio.start()
                    reopens += 1
                    record("audio", event="reopen", n=reopens, ok=info.get("out") is not None and info.get("in") is not None)
                except Exception as error:  # noqa: BLE001
                    record("error", where="audio-reopen", detail=str(error))
            now = time.perf_counter()
            if now < next_tick:
                time.sleep(min(0.002, next_tick - now))
                continue
            next_tick += interval
            if step["name"] == "seq7":
                reply = link.seq_write(EQ_START, seq7)
            elif step["name"] == "rand7":
                reply = link.rand_write([(EQ_START + index, seq7[index]) for index in range(7)])
            elif step["name"] == "seq2":
                reply = link.seq_write(EQ_START, seq7[:2])
            else:
                reply = link.seq_write(EQ_START, seq7[:1])
            if reply.get("ok"):
                ok += 1
                latencies.append(reply["latencyMs"])
            else:
                fails += 1
                record("write-fail", step=step["name"], reason=reply.get("reason"))
        entry = {
            "name": step["name"],
            "desc": step["desc"],
            "ok": ok,
            "fails": fails,
            "reopens": reopens,
            "elapsed": round(time.perf_counter() - started, 1),
            "latency": burnin.latency_stats(latencies),
            "hang": heartbeat.hang,
            "audio": audio.snapshot(),
        }
        results.append(entry)
        record("step", event="end", **entry)
        if heartbeat.hang is not None:
            break

    heartbeat.stop()
    hung = heartbeat.hang is not None
    if hung:
        snapshot = audio.snapshot()
        present = burnin.device_present()
        record("hang", **heartbeat.hang, audio=snapshot, audioStalled=audio.stalls(), devicePresent=present)
    audio.stop()
    (out_dir / "summary.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    device.close()
    if hung:
        print("\n设备卡死，需要拔插一次 USB 才能继续。")
        return 3
    print("\n全部步骤通过，未复现卡死。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""全开长跑接力：连跑 N 轮，每轮之间自动等拔插。

    python scripts/probes/burnin-soak-multi.py --rounds=3 --seconds=7200

为什么需要"接力"：本轮实测的卡死是**永久性**的（固件主循环停摆、USB 枚举还在），
除了物理断电没有任何软件复位手段（本机没有管理员权限，`pnputil /restart-device`
也用不了）。所以每跑死一次就要人拔插一次，脚本自己把这几段串起来：
跑一轮 → 卡死就打印提示并等设备回来 → 自动开下一轮 → 最后汇总出报告。

每轮都调用 `burnin-m001.py --run --soak`，配置完全一致：
全部效果器开启（含三分频动态）+ 录音/放音双流 + 2 Hz 全量读 + 0.2 Hz 写同值 + 0.5 Hz 心跳。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import pathlib
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("burnin", ROOT / "scripts" / "probes" / "burnin-m001.py")
burnin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(burnin)

OUT = ROOT / "artifacts"
REPORT_DIR = OUT / "burnin-soak-multi"


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def device_alive() -> bool:
    targets = [
        item
        for item in burnin.hidwin.enumerate_hid()
        if item.get("vid") and int(item["vid"], 16) == burnin.VID and int(item["pid"], 16) == burnin.PID
    ]
    if not targets:
        return False
    try:
        device = burnin.hidwin.HidDevice(targets[0]["path"])
    except Exception:  # noqa: BLE001
        return False
    try:
        link = burnin.Link(device)
        reply = link.seq_read(burnin.PRESET_START, 4, timeout_ms=400.0, retries=0)
        return bool(reply.get("ok"))
    finally:
        device.close()


def wait_for_device(wait_s: float, label: str) -> bool:
    """等设备回到"不仅枚举得到、而且真的答应参数请求"的状态。"""
    started = time.time()
    deadline = started + wait_s
    announced = False
    while time.time() < deadline:
        if device_alive():
            log(f"{label}：设备已就绪（等了 {time.time() - started:.0f} s）")
            return True
        if not announced or (time.time() - started) % 60 < 3:
            log(f"{label}：等待拔插…（已等 {time.time() - started:.0f} s / 上限 {wait_s:.0f} s）")
            announced = True
        time.sleep(3)
    return False


def run_round(index: int, options: argparse.Namespace, baseline: str | None) -> dict:
    prefix = "audio" if options.mode == "audio-only" else "soak"
    tag = f"{options.tag}-r{index}"
    out_dir = OUT / f"burnin-{tag}"
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / "run.log"
    if options.mode == "audio-only":
        command = [
            options.python,
            "-u",
            str(ROOT / "scripts" / "probes" / "burnin-audio-only.py"),
            f"--seconds={options.seconds:.0f}",
            f"--tag={tag}",
        ]
    else:
        command = [
            options.python,
            "-u",
            str(ROOT / "scripts" / "probes" / "burnin-m001.py"),
            "--run",
            "--soak",
            f"--seconds={options.seconds:.0f}",
            f"--tag={tag}",
            f"--audio-wait={options.audio_wait:.0f}",
        ]
        if baseline:
            command.append(f"--baseline={baseline}")
    log(f"第 {index} 轮开始（{prefix}）：{' '.join(command[-4:])}")
    started = time.time()
    with log_path.open("w", encoding="utf-8") as handle:
        completed = subprocess.run(command, cwd=str(ROOT), stdout=handle, stderr=subprocess.STDOUT, env={**dict(__import__("os").environ), "PYTHONIOENCODING": "utf-8"})
    wall = time.time() - started
    summary_path = out_dir / "summary.json"
    summary = {}
    if summary_path.exists():
        try:
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            summary = {}
    if options.mode == "audio-only":
        hang = summary.get("hang")
        result = {
            "round": index,
            "tag": tag,
            "mode": options.mode,
            "exitCode": completed.returncode,
            "wallMinutes": round(wall / 60.0, 2),
            "verdict": summary.get("verdict", "unknown"),
            "ranSeconds": summary.get("elapsed"),
            "requests": 0,
            "timeouts": 0,
            "latency": {"count": 0},
            "audio": {
                "outCompletions": (hang or {}).get("snapshot", {}).get("outCompletions"),
                "inCompletions": (hang or {}).get("snapshot", {}).get("inCompletions"),
            },
            "audioRestarts": summary.get("audioRestarts"),
            "hang": hang,
            "log": str(log_path.relative_to(ROOT)),
            "summary": str(summary_path.relative_to(ROOT)) if summary_path.exists() else None,
        }
    else:
        phase = (summary.get("phases") or [{}])[-1]
        hang = (summary.get("hangs") or [None])[0]
        result = {
            "round": index,
            "tag": tag,
            "mode": options.mode,
            "exitCode": completed.returncode,
            "wallMinutes": round(wall / 60.0, 2),
            "verdict": phase.get("verdict", "unknown"),
            "ranSeconds": phase.get("elapsedSeconds"),
            "requests": (phase.get("hid") or {}).get("requests"),
            "timeouts": (phase.get("hid") or {}).get("timeouts"),
            "latency": (phase.get("hid") or {}).get("latency"),
            "audio": (phase.get("audioStats") or {}),
            "hang": hang,
            "log": str(log_path.relative_to(ROOT)),
            "summary": str(summary_path.relative_to(ROOT)) if summary_path.exists() else None,
        }
    if hang:
        log(f"第 {index} 轮：卡死，运行 {result['ranSeconds']} s（{round((result['ranSeconds'] or 0)/60.0,1)} min），需要拔插")
        result["deathMinute"] = round((result["ranSeconds"] or 0) / 60.0, 2)
    elif result.get("verdict") in ("ok", "survived"):
        log(f"第 {index} 轮：跑满 {result['ranSeconds']} s 未卡死")
        result["deathMinute"] = None
    else:
        log(f"第 {index} 轮：异常结束（exit={completed.returncode}，verdict={result['verdict']}），见 {result['log']}")
        result["deathMinute"] = None
    return result


def write_report(results: list[dict]) -> None:
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    deaths = [item["deathMinute"] for item in results if item.get("deathMinute")]
    lines = [
        "# 全开长跑 · 多轮结果",
        "",
        f"- 生成时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 轮次：{len(results)}　卡死：{len(deaths)} 轮",
        "",
        "## 每轮结果",
        "",
        "| 轮 | 模式 | 运行时长 | 请求数 | 超时 | 时延 p50 / max (ms) | 音频 out / in | 结论 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for item in results:
        latency = item.get("latency") or {}
        audio = item.get("audio") or {}
        if item.get("deathMinute"):
            verdict = f"**卡死于 {item['deathMinute']} min**"
        elif item.get("verdict") in ("ok", "survived"):
            verdict = "跑满未卡死"
        else:
            verdict = f"异常（{item.get('verdict')}）"
        lines.append(
            "| {} | {} | {} s | {} | {} | {} / {} | {} / {} | {} |".format(
                item["round"],
                "零HID" if item.get("mode") == "audio-only" else "恒定HID",
                item.get("ranSeconds"),
                item.get("requests") if item.get("mode") != "audio-only" else "0",
                item.get("timeouts") if item.get("mode") != "audio-only" else "—",
                latency.get("p50Ms", "-"),
                latency.get("maxMs", "-"),
                audio.get("outCompletions", "-"),
                audio.get("inCompletions", "-"),
                verdict,
            )
        )
    if deaths:
        lines += [
            "",
            "## 死亡时间",
            "",
            "　".join(f"第 {item['round']} 轮 {item['deathMinute']} min" for item in results if item.get("deathMinute")),
            "",
            f"最短 {min(deaths)} min / 最长 {max(deaths)} min / 均值 {round(sum(deaths) / len(deaths), 2)} min",
        ]
        for item in results:
            hang = item.get("hang") or {}
            if hang:
                lines.append(
                    f"- 第 {item['round']} 轮：HID 连续 {hang.get('consecutiveFails')} 次无应答，"
                    f"最后成功心跳后静默 {hang.get('lastOkSilentMs')} ms；"
                    f"音频停流={hang.get('audioStalled')}，仍在总线={hang.get('devicePresent')}，"
                    f"恢复={json.dumps(hang.get('recovery'), ensure_ascii=False)}"
                )
    lines.append("")
    (REPORT_DIR / "report.md").write_text("\n".join(lines), encoding="utf-8")
    (REPORT_DIR / "summary.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--mode", choices=("soak", "audio-only"), default="soak", help="soak=全开+恒定HID流量；audio-only=全开+录音放音、零HID流量")
    parser.add_argument("--seconds", type=float, default=7200.0, help="每轮上限")
    parser.add_argument("--wait-s", type=float, default=3600.0, help="每次等拔插的上限")
    parser.add_argument("--audio-wait", type=float, default=90.0)
    parser.add_argument("--tag", default="soak-multi")
    parser.add_argument("--python", default=sys.executable)
    options = parser.parse_args()

    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    log(
        f"接力开始：{options.rounds} 轮 × 上限 {options.seconds/60:.0f} min，"
        + (
            "模式=全开 + 录音放音 + 2 Hz 读 + 0.2 Hz 写同值"
            if options.mode == "soak"
            else "模式=全开 + 录音放音 + **零 HID 流量**（配置完即关闭句柄）"
        )
    )
    results: list[dict] = []
    baseline: str | None = None
    for index in range(1, options.rounds + 1):
        if not wait_for_device(options.wait_s, f"第 {index} 轮前"):
            log(f"等不到设备，第 {index} 轮放弃；已完成的轮次照常出报告")
            break
        result = run_round(index, options, baseline)
        results.append(result)
        write_report(results)
        if index == 1 and result.get("summary"):
            baseline = str((OUT / f"burnin-{options.tag}-r1").relative_to(ROOT))
        # 卡死时下一轮会卡在 wait_for_device，提示用户拔插
        if result.get("deathMinute") and index < options.rounds:
            log("请拔插一次 USB，脚本会自动开始下一轮")
    write_report(results)
    log(f"完成：{len(results)} 轮，卡死 {len([r for r in results if r.get('deathMinute')])} 轮，报告 {REPORT_DIR / 'report.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

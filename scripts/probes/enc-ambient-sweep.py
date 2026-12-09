"""环境声 A/B 扫描（精简版：只写必要的寄存器，避免频繁写 Flash 把设备拖慢）。

    python scripts/probes/enc-ambient-sweep.py [--lead 8] [--segment 5]

配对：门控对照 / 旧降噪开关 / 三项强抑制 / use_adj / 档位 1 vs 3。
结果写 artifacts/v15/enc-ambient-sweep-<stamp>.json。
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "dfu"))
import hidwin  # noqa: E402

VID = 0x0A67
PID = 0x0010
OUT_ID = 0x51
IN_ID = 0x11
PAYLOAD = 63

TRIO_DEFAULT = {0x2079: 1, 0x207A: 1000, 0x207B: 250}
TRIO_STRONG = {0x2079: 1, 0x207A: 5000, 0x207B: 1}

# (名称, A 参数, B 参数, 轮数)
PAIRS = [
    ("门控对照：门开(-91 dB) vs 门关(0 dB)", {0x205B: 0}, {0x205B: 91}, 2),
    ("旧降噪开关：关 vs 开（档位保持 3）", {0x2024: 0}, {0x2024: 1}, 3),
    ("ENC 三项（0x2024=1）：默认 vs 强抑制", TRIO_DEFAULT, TRIO_STRONG, 3),
    ("ENC_use_adj（0x2024=1）：1 vs 0", {0x2079: 1}, {0x2079: 0}, 3),
    ("档位 1 vs 档位 3（预设自带三项）", {0x2025: 1}, {0x2025: 3}, 2),
]


def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc & 0xFFFF


def encode(func: int, data: bytes) -> bytes:
    length = len(data) + 6
    body = bytes([0x00, func, (length >> 8) & 0xFF, length & 0xFF]) + data
    crc = crc16(body)
    return body + bytes([crc & 0xFF, (crc >> 8) & 0xFF])


def decode_stream(buffer: bytes) -> list[dict]:
    frames = []
    offset = 0
    while len(buffer) - offset >= 4:
        while offset + 1 < len(buffer) and buffer[offset] == 0 and buffer[offset + 1] == 0:
            offset += 1
        if len(buffer) - offset < 4:
            break
        length = (buffer[offset + 2] << 8) | buffer[offset + 3]
        if length < 6 or length > 512 or length > len(buffer) - offset:
            offset += 1
            continue
        if crc16(buffer[offset : offset + length - 2]) != (buffer[offset + length - 2] | (buffer[offset + length - 1] << 8)):
            offset += 1
            continue
        frames.append({"func": buffer[offset + 1], "data": bytes(buffer[offset + 4 : offset + length - 2])})
        offset += length
    return frames


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lead", type=float, default=8.0)
    parser.add_argument("--segment", type=float, default=5.0)
    args = parser.parse_args()

    targets = [
        item
        for item in hidwin.enumerate_hid()
        if item.get("vid") and int(item["vid"], 16) == VID and int(item["pid"], 16) == PID
    ]
    if not targets:
        print("设备不在线")
        return 1
    device = hidwin.HidDevice(targets[0]["path"])

    def send(frame: bytes) -> None:
        while device.read(5) is not None:
            pass
        for offset in range(0, len(frame), PAYLOAD):
            chunk = frame[offset : offset + PAYLOAD]
            device.write(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)), 5000)
            time.sleep(0.003)

    def write(addr: int, raw: int, attempts: int = 3) -> str:
        for _ in range(attempts):
            try:
                send(encode(0x10, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF])))
            except TimeoutError:
                time.sleep(0.6)
                continue
            ack = None
            deadline = time.perf_counter() + 0.5
            buffer = bytearray()
            while time.perf_counter() < deadline:
                report = device.read(10)
                if report is None:
                    continue
                buffer += report[1:] if report and report[0] == IN_ID else report
                for frame in decode_stream(bytes(buffer)):
                    if frame["func"] == 0x02:
                        ack = f"0x{int.from_bytes(frame['data'][:2], 'big'):04X}"
                buffer.clear()
                if ack:
                    break
            time.sleep(0.25)
            if ack:
                return ack
        return "no ack"

    def preset() -> None:
        # 门常开、门使能、旧降噪开、档位 3、三项默认
        values = {0x205B: 0, 0x2074: 1, 0x2025: 3, 0x2024: 1}
        values.update(TRIO_DEFAULT)
        for addr, raw in values.items():
            write(addr, raw)

    print(f"预设环境（门开、旧降噪开、档位 3）…", flush=True)
    preset()
    print(f"等待 {args.lead:g}s 让探针启动…", flush=True)
    time.sleep(args.lead)

    started = time.time()
    log = {"startedAt": started, "segmentSeconds": args.segment, "pairs": []}
    segment_index = 0
    for pair_name, arm_a, arm_b, cycles in PAIRS:
        pair = {"name": pair_name, "segments": []}
        for cycle in range(1, cycles + 1):
            for arm_name, values in (("A", arm_a), ("B", arm_b)):
                t0 = time.time()
                acks = {hex(addr): write(addr, raw) for addr, raw in values.items()}
                settle_at = time.time()
                while time.time() < settle_at + 1.2:
                    time.sleep(0.05)
                segment_index += 1
                t1 = started + segment_index * args.segment
                while time.time() < t1 - 0.05:
                    time.sleep(0.05)
                entry = {
                    "pair": pair_name,
                    "cycle": cycle,
                    "arm": arm_name,
                    "t0": t0,
                    "settleAt": settle_at + 1.2,
                    "t1": time.time(),
                    "values": {hex(addr): raw for addr, raw in values.items()},
                    "acks": acks,
                }
                pair["segments"].append(entry)
                print(json.dumps(entry, ensure_ascii=False), flush=True)
        log["pairs"].append(pair)
    log["endedAt"] = time.time()

    # 收尾：门开、旧降噪关、档位 0、三项默认
    final = {0x205B: 0, 0x2074: 1, 0x2025: 0, 0x2024: 0}
    final.update(TRIO_DEFAULT)
    for addr, raw in final.items():
        write(addr, raw)

    out_dir = ROOT / "artifacts" / "v15"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"enc-ambient-sweep-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")
    print("JSON:", out, flush=True)
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

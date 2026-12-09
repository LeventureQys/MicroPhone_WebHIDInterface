"""ENC 参数 A/B 扫描：按时间片改设备参数，配合 Electron 探针记录麦克风电平。

    python scripts/probes/enc-audio-sweep.py [--lead 6] [--block 6] [--tail 3]

每个时间片：写参数 → 等 1.2 s 让 DSP 生效 → 保持到片尾。所有写入/回执/时间戳
写到 artifacts/v15/enc-audio-sweep-<stamp>.json，供与探针采样对齐分析。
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

# 每片顺序即写入顺序（0x2025 先写，避免固件在它=0 时把 0x2079/0x207B 改掉）
BLOCKS = [
    ("默认（0x2024=0，ENC 默认 1/1000/250）", {0x2025: 0, 0x2024: 0, 0x2074: 1, **TRIO_DEFAULT}),
    ("use_adj=0", {0x2025: 0, 0x2024: 0, 0x2074: 1, 0x2079: 0, 0x207A: 1000, 0x207B: 250}),
    ("over_sub=5.0 / min_gain=0.001（强抑制）", {0x2025: 0, 0x2024: 0, 0x2074: 1, 0x2079: 1, 0x207A: 5000, 0x207B: 1}),
    ("over_sub=0.001 / min_gain=5.0（弱抑制）", {0x2025: 0, 0x2024: 0, 0x2074: 1, 0x2079: 1, 0x207A: 1, 0x207B: 5000}),
    ("旧降噪开 level=14", {0x2025: 14, 0x2024: 1, 0x2074: 1, **TRIO_DEFAULT}),
    ("旧降噪开 level=0", {0x2025: 0, 0x2024: 1, 0x2074: 1, **TRIO_DEFAULT}),
    ("收尾：全部默认", {0x2025: 0, 0x2024: 0, 0x2074: 1, **TRIO_DEFAULT}),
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
    while offset < len(buffer):
        while offset + 1 < len(buffer) and buffer[offset] == 0 and buffer[offset + 1] == 0:
            offset += 1
        if len(buffer) - offset < 4:
            break
        length = (buffer[offset + 2] << 8) | buffer[offset + 3]
        if length < 6 or length > 512:
            offset += 1
            continue
        if length > len(buffer) - offset:
            break
        if crc16(buffer[offset : offset + length - 2]) != (buffer[offset + length - 2] | (buffer[offset + length - 1] << 8)):
            offset += 1
            continue
        frames.append({"func": buffer[offset + 1], "data": bytes(buffer[offset + 4 : offset + length - 2])})
        offset += length
    return frames


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lead", type=float, default=6.0, help="开始前等待秒数（让探针先启动）")
    parser.add_argument("--block", type=float, default=6.0, help="每个时间片秒数")
    parser.add_argument("--tail", type=float, default=3.0, help="全部写完后再等几秒")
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
            device.write(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)))
            time.sleep(0.002)

    def collect(ms: float) -> list[dict]:
        buffer = bytearray()
        out = []
        deadline = time.perf_counter() + ms / 1000
        while time.perf_counter() < deadline:
            report = device.read(10)
            if report is None:
                continue
            buffer += report[1:] if report and report[0] == IN_ID else report
            for frame in decode_stream(bytes(buffer)):
                out.append(frame)
            buffer.clear()
        return out

    def write(addr: int, raw: int) -> str:
        send(encode(0x10, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF])))
        ack = None
        for frame in collect(300):
            if frame["func"] == 0x02:
                ack = f"0x{int.from_bytes(frame['data'][:2], 'big'):04X}"
        time.sleep(0.12)
        return ack or "no ack"

    print(f"等待 {args.lead:g}s 让探针启动…", flush=True)
    time.sleep(args.lead)
    started = time.time()
    log = {"startedAt": started, "blockSeconds": args.block, "blocks": []}
    for index, (name, values) in enumerate(BLOCKS):
        t0 = time.time()
        acks = []
        for addr, raw in values.items():
            acks.append({"addr": hex(addr), "raw": raw, "ack": write(addr, raw)})
        settle_until = t0 + 1.2
        while time.time() < settle_until:
            time.sleep(0.05)
        # 片内剩余时间保持不动
        t1 = started + (index + 1) * args.block
        while time.time() < t1 - 0.05:
            time.sleep(0.05)
        entry = {
            "name": name,
            "index": index,
            "t0": t0,
            "settleAt": t0 + 1.2,
            "t1": time.time(),
            "values": {hex(addr): raw for addr, raw in values.items()},
            "acks": acks,
        }
        log["blocks"].append(entry)
        print(json.dumps(entry, ensure_ascii=False), flush=True)
    time.sleep(args.tail)
    log["endedAt"] = time.time()

    out_dir = ROOT / "artifacts" / "v15"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"enc-audio-sweep-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")
    print("JSON:", out, flush=True)
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

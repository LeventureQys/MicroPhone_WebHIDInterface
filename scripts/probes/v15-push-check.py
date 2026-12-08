"""写 0x2025=14 后设备主动上报了什么（0x10 推送语义，V0.0.8）。

    python scripts/probes/v15-push-check.py

只写一次并回读，观察 ACK 之后的 0x10 帧内容，最后把值写回原样。
"""

from __future__ import annotations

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


def words(data: bytes) -> dict:
    return {
        hex((data[o] << 8) | data[o + 1]): (data[o + 2] << 8) | data[o + 3]
        for o in range(0, len(data) - 3, 4)
    }


def main() -> int:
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

    def read(addr: int) -> int | None:
        send(encode(0x12, bytes([(addr >> 8) & 0xFF, addr & 0xFF])))
        for frame in collect(400):
            if frame["func"] == 0x12:
                return words(frame["data"]).get(hex(addr))
        return None

    original = read(0x2025)
    print("原值 0x2025 =", original)

    for target_value in (14, 3):
        print(f"写 0x2025 = {target_value}")
        send(encode(0x10, bytes([0x20, 0x25, (target_value >> 8) & 0xFF, target_value & 0xFF])))
        frames = collect(900)
        for frame in frames:
            label = {0x02: "ACK", 0x10: "推送", 0x12: "读回", 0x13: "读回"}.get(frame["func"], hex(frame["func"]))
            if frame["func"] == 0x02:
                print(f"  {label}: 0x{int.from_bytes(frame['data'][:2], 'big'):04X}")
            elif frame["func"] == 0x10:
                print(f"  {label}: {words(frame['data'])}")
            else:
                print(f"  {label}: {frame['data'].hex()}")
        time.sleep(0.3)
        print("  回读 0x2025 =", read(0x2025))

    if isinstance(original, int):
        send(encode(0x10, bytes([0x20, 0x25, (original >> 8) & 0xFF, original & 0xFF])))
        collect(400)
        time.sleep(0.3)
        print("恢复后 0x2025 =", read(0x2025))
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""复核：0x2025 写 0 / 非 0 时三项 ENC 是否被固件改写（多次采样，排除读缓存干扰）。

    python scripts/probes/v15-coupling2.py
"""

from __future__ import annotations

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

    def drain(ms: float) -> None:
        deadline = time.perf_counter() + ms / 1000
        while time.perf_counter() < deadline:
            device.read(5)

    def read(addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        send(encode(0x12, payload))
        buffer = bytearray()
        deadline = time.perf_counter() + 0.6
        while time.perf_counter() < deadline:
            report = device.read(10)
            if report is None:
                continue
            buffer += report[1:] if report and report[0] == IN_ID else report
            for frame in decode_stream(bytes(buffer)):
                if frame["func"] == 0x12:
                    data = frame["data"]
                    return {
                        hex((data[o] << 8) | data[o + 1]): (data[o + 2] << 8) | data[o + 3]
                        for o in range(0, len(data) - 3, 4)
                    }
            buffer.clear()
        return {}

    def write(addr: int, raw: int) -> None:
        send(encode(0x10, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF])))
        drain(0.6)
        time.sleep(0.2)

    watch = [0x2024, 0x2025, 0x2079, 0x207A, 0x207B]
    for round_no in range(2):
        print(f"--- 第 {round_no + 1} 轮")
        write(0x2079, 1)
        write(0x207A, 1000)
        write(0x207B, 250)
        print("  写回 ENC 默认后 ×3:", [read(watch) for _ in range(3)])
        write(0x2025, 7)
        print("  0x2025=7 后 ×3:", [read(watch) for _ in range(3)])
        write(0x2025, 0)
        print("  0x2025=0 后 ×3:", [read(watch) for _ in range(3)])
        write(0x2025, 14)
        print("  0x2025=14 后 ×2:", [read(watch) for _ in range(2)])
        write(0x2025, 0)
        print("  0x2025=0 后 ×2:", [read(watch) for _ in range(2)])
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

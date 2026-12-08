"""一次性写 0x2025（降噪档位）并回读，调试界面回填用。

    python scripts/probes/v15-set-level.py <raw>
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
    if len(sys.argv) < 2:
        print("usage: v15-set-level.py <raw 0..14>")
        return 2
    value = int(sys.argv[1], 0)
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

    send(encode(0x10, bytes([0x20, 0x25, (value >> 8) & 0xFF, value & 0xFF])))
    time.sleep(0.2)
    while device.read(10) is not None:
        pass
    send(encode(0x12, bytes([0x20, 0x25])))
    buffer = bytearray()
    deadline = time.perf_counter() + 0.8
    while time.perf_counter() < deadline:
        report = device.read(10)
        if report is None:
            continue
        buffer += report[1:] if report and report[0] == IN_ID else report
        for frame in decode_stream(bytes(buffer)):
            if frame["func"] == 0x12:
                data = frame["data"]
                print(f"0x2025 = {(data[2] << 8) | data[3]}")
                device.close()
                return 0
    print("no reply")
    device.close()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

"""把 V0.5 新增/调整的几项写回参数表默认值（取证脚本收尾用）。

    python scripts/probes/v15-restore-defaults.py

覆盖 0x2024 降噪开关 / 0x2025 降噪档位 / 0x2072–0x2078 灯效 / 0x2079–0x207B ENC。
注意顺序：固件 0.0.8 写 0x2025=0 会把 0x2079/0x207B 改成它内部的一组值，
所以先写 0x2025，再写三项 ENC，最后回读核对。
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
FUNC_RAND_READ = 0x12
FUNC_RAND_WRITE = 0x10
FUNC_ACK = 0x02

# 参数表 V0.5 的默认原始值（顺序即写入顺序）
DEFAULTS = [
    (0x2025, 0),   # 降噪强度
    (0x2079, 1),   # ENC_use_adj
    (0x207A, 1000),  # ENC_over_sub = 1.000
    (0x207B, 250),   # ENC_min_gain = 0.250
    (0x2024, 0),   # 降噪开关（关）
    (0x2074, 1),   # NoiseGate 使能（开）
    (0x2072, 1),   # RGB 开
    (0x2073, 0),   # 灯效模式 0
    (0x2076, 255),
    (0x2077, 255),
    (0x2078, 255),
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
    targets = [
        item
        for item in hidwin.enumerate_hid()
        if item.get("vid") and int(item["vid"], 16) == VID and int(item["pid"], 16) == PID
    ]
    if not targets:
        print("设备不在线")
        return 1
    device = hidwin.HidDevice(targets[0]["path"])

    def exchange(func: int, data: bytes, wait_ms: float = 2.0) -> dict | None:
        frame = encode(func, data)
        while device.read(5) is not None:
            pass
        for offset in range(0, len(frame), PAYLOAD):
            chunk = frame[offset : offset + PAYLOAD]
            device.write(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)))
            time.sleep(0.002)
        buffer = bytearray()
        deadline = time.perf_counter() + wait_ms
        while time.perf_counter() < deadline:
            report = device.read(10)
            if report is None:
                continue
            buffer += report[1:] if report and report[0] == IN_ID else report
            for frame in decode_stream(bytes(buffer)):
                if frame["func"] in (FUNC_ACK, FUNC_RAND_READ):
                    return frame
        return None

    def write(addr: int, raw: int) -> str:
        reply = exchange(FUNC_RAND_WRITE, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF]))
        if not reply or reply["func"] != FUNC_ACK:
            return "no ack"
        code = int.from_bytes(reply["data"][:2], "big")
        time.sleep(0.12)
        return f"ACK 0x{code:04X}"

    def read(addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        reply = exchange(FUNC_RAND_READ, payload)
        if not reply or reply["func"] != FUNC_RAND_READ:
            return {"error": "no data"}
        data = reply["data"]
        return {
            hex((data[o] << 8) | data[o + 1]): (data[o + 2] << 8) | data[o + 3]
            for o in range(0, len(data) - 3, 4)
        }

    print("写回 V0.5 默认值：")
    for addr, raw in DEFAULTS:
        print(f"  0x{addr:04X} = {raw:<5} → {write(addr, raw)}")
    print("回读:", read([addr for addr, _ in DEFAULTS]))
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

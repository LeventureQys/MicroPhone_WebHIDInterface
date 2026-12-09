"""给设备写少量寄存器（带重试/重开句柄），用于在启动探针前摆好 A/B 条件。

    python scripts/probes/enc-set-state.py --set 0x2024=1,0x2025=3,0x2079=1,0x207A=1000,0x207B=250

写完回读全部 0x2024/0x2025/0x2074/0x2079-0x207B 并打印 JSON。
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
WATCH = [0x2024, 0x2025, 0x2074, 0x2079, 0x207A, 0x207B]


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


class Link:
    def __init__(self) -> None:
        paths = [
            item["path"]
            for item in hidwin.enumerate_hid()
            if item.get("vid") and int(item["vid"], 16) == VID and int(item["pid"], 16) == PID
        ]
        if not paths:
            raise SystemExit("设备不在线")
        self.path = paths[0]
        self.device = hidwin.HidDevice(self.path)

    def reopen(self) -> None:
        try:
            self.device.close()
        except Exception:
            pass
        time.sleep(0.6)
        self.device = hidwin.HidDevice(self.path)
        time.sleep(0.3)

    def exchange(self, func: int, data: bytes, wait_ms: float = 0.6) -> dict | None:
        frame = encode(func, data)
        while self.device.read(10) is not None:
            pass
        for offset in range(0, len(frame), PAYLOAD):
            chunk = frame[offset : offset + PAYLOAD]
            self.device.write(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)), 5000)
            time.sleep(0.004)
        buffer = bytearray()
        deadline = time.perf_counter() + wait_ms
        while time.perf_counter() < deadline:
            report = self.device.read(15)
            if report is None:
                continue
            buffer += report[1:] if report and report[0] == IN_ID else report
            for item in decode_stream(bytes(buffer)):
                if item["func"] in (0x02, 0x12):
                    return item
            buffer.clear()
        return None

    def write(self, addr: int, raw: int) -> str:
        for attempt in range(1, 5):
            try:
                reply = self.exchange(0x10, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF]))
            except Exception as error:  # noqa: BLE001 - USB 层错误一律重开重试
                print(f"  写 0x{addr:04X} 异常（第 {attempt} 次）：{error}", flush=True)
                self.reopen()
                continue
            if reply and reply["func"] == 0x02:
                code = int.from_bytes(reply["data"][:2], "big")
                time.sleep(0.35)
                return f"0x{code:04X}"
            time.sleep(0.5)
            self.reopen()
        return "no ack"

    def read(self, addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        reply = self.exchange(0x12, payload)
        if not reply or reply["func"] != 0x12:
            return {}
        data = reply["data"]
        return {(data[o] << 8) | data[o + 1]: (data[o + 2] << 8) | data[o + 3] for o in range(0, len(data) - 3, 4)}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--set", default="")
    args = parser.parse_args()
    pairs = []
    for chunk in args.set.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        addr_text, raw_text = chunk.split("=")
        pairs.append((int(addr_text, 0), int(raw_text, 0)))
    link = Link()
    results = []
    for addr, raw in pairs:
        ack = link.write(addr, raw)
        results.append({"addr": hex(addr), "raw": raw, "ack": ack})
        print(f"  0x{addr:04X} = {raw} → {ack}", flush=True)
    time.sleep(0.3)
    values = link.read(WATCH)
    print(json.dumps({"writes": results, "readback": {hex(k): v for k, v in values.items()}}, ensure_ascii=False))
    link.device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

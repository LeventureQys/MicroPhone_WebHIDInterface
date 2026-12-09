"""ENC 三项写入的回执形态（V0.0.8 真机）：0x10 写 → ACK 帧 + 可选设备推送。

    python scripts/probes/v15-enc-ack.py

依次改写 0x2079 / 0x207A / 0x207B 再写回原值，逐条记录 ACK 码、耗时、
以及 ACK 之后设备主动推的 0x10 帧内容。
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

    def send(frame: bytes) -> float:
        while device.read(5) is not None:
            pass
        started = time.perf_counter()
        for offset in range(0, len(frame), PAYLOAD):
            chunk = frame[offset : offset + PAYLOAD]
            device.write(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)))
            time.sleep(0.002)
        return started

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

    def words(data: bytes) -> dict:
        return {
            hex((data[o] << 8) | data[o + 1]): (data[o + 2] << 8) | data[o + 3]
            for o in range(0, len(data) - 3, 4)
        }

    def read(addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        send(encode(0x12, payload))
        for frame in collect(400):
            if frame["func"] == 0x12:
                return words(frame["data"])
        return {}

    def write(addr: int, raw: int) -> dict:
        started = send(encode(0x10, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF])))
        buffer = bytearray()
        ack = None
        ack_ms = None
        pushes = []
        deadline = time.perf_counter() + 0.6
        while time.perf_counter() < deadline:
            report = device.read(5)
            if report is None:
                continue
            now = (time.perf_counter() - started) * 1000
            buffer += report[1:] if report and report[0] == IN_ID else report
            for frame in decode_stream(bytes(buffer)):
                if frame["func"] == 0x02 and ack is None:
                    ack = f"0x{int.from_bytes(frame['data'][:2], 'big'):04X}"
                    ack_ms = round(now, 1)
                elif frame["func"] == 0x10:
                    pushes.append(words(frame["data"]))
            buffer.clear()
        return {
            "addr": hex(addr),
            "raw": raw,
            "ack": ack,
            "ackMs": ack_ms,
            "pushes": pushes,
        }

    before = read([0x2079, 0x207A, 0x207B])
    print("写入前:", before)
    trials = []
    for addr, value in ((0x2079, 0), (0x207A, 1200), (0x207B, 500)):
        result = write(addr, value)
        trials.append(result)
        print(json.dumps(result, ensure_ascii=False))
        time.sleep(0.3)
    print("改值后回读:", read([0x2079, 0x207A, 0x207B]))
    for addr, key in ((0x2079, "0x2079"), (0x207A, "0x207a"), (0x207B, "0x207b")):
        original = before.get(key)
        if isinstance(original, int):
            result = write(addr, original)
            result["restore"] = True
            trials.append(result)
            print(json.dumps(result, ensure_ascii=False))
        time.sleep(0.3)
    print("还原后回读:", read([0x2079, 0x207A, 0x207B]))

    # 写只读/越界地址的对照：失败回执长什么样
    print("对照：写只读 0x2023（MIC 增益） =", json.dumps(write(0x2023, 50), ensure_ascii=False))
    print("对照：写越界 0x2079 = 2（范围 0..1） =", json.dumps(write(0x2079, 2), ensure_ascii=False))
    print("对照后回读:", read([0x2023, 0x2079]))

    out_dir = ROOT / "artifacts" / "v15"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"enc-ack-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps({"before": before, "trials": trials}, ensure_ascii=False, indent=2), encoding="utf-8")
    print("JSON:", out)
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

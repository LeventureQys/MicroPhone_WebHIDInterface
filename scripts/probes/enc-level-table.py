"""读出 0x2025（降噪档位，0–14 共 15 档）每一档对应的三项 ENC 参数。

    python scripts/probes/enc-level-table.py

对每一档：写 0x2025 = n → 等 250 ms → 读 0x2079 / 0x207A / 0x207B（以及 0x2024/0x2074）。
结束后把 0x2025 写回 0，三项 ENC 写回参数表默认值（1 / 1000 / 250）。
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

    def read(addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        send(encode(0x12, payload))
        for frame in collect(500):
            if frame["func"] == 0x12:
                data = frame["data"]
                return {
                    (data[o] << 8) | data[o + 1]: (data[o + 2] << 8) | data[o + 3]
                    for o in range(0, len(data) - 3, 4)
                }
        return {}

    before = read(WATCH)
    print("起始状态:", {hex(k): v for k, v in before.items()})

    if "--old-enc" in sys.argv:
        print("先把 0x2024（原环境降噪开关）打开:", write(0x2024, 1))
        time.sleep(0.3)

    rows = []
    for level in range(15):
        # 先切到一个相邻档位，保证下一次写入是"真的变化"——固件对同值写入不重新套用预设
        decoy = (level + 1) % 15
        write(0x2025, decoy)
        time.sleep(0.2)
        ack = write(0x2025, level)
        time.sleep(0.25)
        values = read(WATCH)
        row = {
            "level": level,
            "decoy": decoy,
            "ack": ack,
            "0x2079 use_adj": values.get(0x2079),
            "0x207A over_sub": values.get(0x207A),
            "0x207A 工程量": None if values.get(0x207A) is None else round(values[0x207A] / 1000, 3),
            "0x207B min_gain": values.get(0x207B),
            "0x207B 工程量": None if values.get(0x207B) is None else round(values[0x207B] / 1000, 3),
            "0x2024": values.get(0x2024),
            "0x2074": values.get(0x2074),
        }
        rows.append(row)
        print(
            f"level {level:>2} | ack {ack} | use_adj={row['0x2079 use_adj']} "
            f"over_sub={row['0x207A over_sub']}({row['0x207A 工程量']}) "
            f"min_gain={row['0x207B min_gain']}({row['0x207B 工程量']}) "
            f"| 0x2024={row['0x2024']} 0x2074={row['0x2074']}"
        )

    print("复原：0x2025=0，ENC 三项回默认")
    print("  0x2025=0 :", write(0x2025, 0))
    for addr, raw in ((0x2079, 1), (0x207A, 1000), (0x207B, 250)):
        print(f"  0x{addr:04X}={raw} :", write(addr, raw))
    final = read(WATCH)
    print("结束状态:", {hex(k): v for k, v in final.items()})

    out_dir = ROOT / "artifacts" / "v15"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"enc-level-table-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps({"before": {hex(k): v for k, v in before.items()}, "rows": rows,
                               "after": {hex(k): v for k, v in final.items()}}, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    print("JSON:", out)
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

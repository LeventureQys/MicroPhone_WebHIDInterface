"""v1.5.0 · V0.0.8 固件上的写入往返（裸 HID，绕开界面）。

    python scripts/probes/v15-enc-write.py

1) 0x2025 降噪强度：V0.5 表把范围从 [0,3] 改成 [0,14]，验证固件是否接受 14 / 越界 15；
2) 0x2079–0x207B：写一组非默认值再回读，确认三项 ENC 是否真的可写；
3) 0x2074 / 0x2024：验证互斥要用的两个旧开关可写可读。
每次写完都等 ACK 0x02，再睡 80 ms（固件写 Flash 期间不响应 USB），最后全部写回原值。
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
FUNC_RAND_READ = 0x12
FUNC_RAND_WRITE = 0x10
FUNC_ACK = 0x02

ACK_TEXT = {
    0x0000: "ACK 0x0000 无错",
    0x0001: "ACK 0x0001 地址错",
    0x0002: "ACK 0x0002 长度错",
    0x0003: "ACK 0x0003 校验错",
    0x0004: "ACK 0x0004 只读",
    0x0005: "ACK 0x0005 数据越界",
}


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

    def exchange(func: int, data: bytes, wait_ms: float = 1.0) -> dict | None:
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
            frames = decode_stream(bytes(buffer))
            if frames:
                return frames[0]
        return None

    def read(addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        reply = exchange(FUNC_RAND_READ, payload, 1.0)
        if reply is None:
            return {"error": "no reply"}
        if reply["func"] != FUNC_RAND_READ:
            code = int.from_bytes(reply["data"][:2], "big") if len(reply["data"]) >= 2 else -1
            return {"error": ACK_TEXT.get(code, f"frame 0x{reply['func']:02X}")}
        data = reply["data"]
        return {
            "entries": {
                hex((data[o] << 8) | data[o + 1]): (data[o + 2] << 8) | data[o + 3]
                for o in range(0, len(data) - 3, 4)
            }
        }

    def write(addr: int, raw: int) -> str:
        reply = exchange(FUNC_RAND_WRITE, bytes([(addr >> 8) & 0xFF, addr & 0xFF, (raw >> 8) & 0xFF, raw & 0xFF]), 3.0)
        if reply is None:
            return "no reply"
        if reply["func"] != FUNC_ACK:
            return f"unexpected frame 0x{reply['func']:02X}"
        code = int.from_bytes(reply["data"][:2], "big")
        time.sleep(0.09)  # 固件写 Flash 期间主循环停摆
        return ACK_TEXT.get(code, f"ACK 0x{code:04X}")

    report: dict = {"device": targets[0].get("product")}

    # ---- 1) 0x2025 降噪强度：V0.5 表 [0,14]
    report["levelBefore"] = read([0x2025])
    original_level = (report["levelBefore"].get("entries") or {}).get("0x2025")
    level_trials = []
    for value in (14, 3, 15):
        level_trials.append({"raw": value, "ack": write(0x2025, value), "readback": read([0x2025])})
    if isinstance(original_level, int):
        level_trials.append({"raw": original_level, "ack": write(0x2025, original_level), "readback": read([0x2025]), "restore": True})
    report["levelTrials"] = level_trials

    # ---- 2) 三项 ENC：写 / 回读 / 还原
    enc_before = read([0x2079, 0x207A, 0x207B])
    report["encBefore"] = enc_before
    enc_trials = []
    for addr, value in ((0x2079, 0), (0x207A, 500), (0x207B, 5000)):
        enc_trials.append({"addr": hex(addr), "raw": value, "ack": write(addr, value), "readback": read([addr])})
    report["encTrials"] = enc_trials
    entries = enc_before.get("entries") or {}
    for key, value in entries.items():
        enc_trials.append({"addr": key, "raw": value, "ack": write(int(key, 16), value), "readback": read([int(key, 16)]), "restore": True})
    report["encAfter"] = read([0x2079, 0x207A, 0x207B])

    # ---- 3) 两个旧开关：关掉再打开，回读
    switch_before = read([0x2024, 0x2074])
    report["switchBefore"] = switch_before
    switch_trials = []
    for addr in (0x2024, 0x2074):
        switch_trials.append({"addr": hex(addr), "raw": 0, "ack": write(addr, 0), "readback": read([addr])})
    report["switchTrials"] = switch_trials
    switch_entries = switch_before.get("entries") or {}
    for key, value in switch_entries.items():
        switch_trials.append({"addr": key, "raw": value, "ack": write(int(key, 16), value), "readback": read([int(key, 16)]), "restore": True})
    report["switchAfter"] = read([0x2024, 0x2074])

    out_dir = ROOT / "artifacts" / "v15"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"enc-write-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    print("JSON:", out)
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

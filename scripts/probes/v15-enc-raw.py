"""v1.5.0 ENC 参数 · 裸 HID 只读核查（不依赖 Electron）。

    python scripts/probes/v15-enc-raw.py

读设备信息区（固件版本）、旧固件支持的 118 项预设区（0x2000..0x2075），
再逐个点读 V0.5 新增地址 0x2076..0x207B 与两项旧开关，写
artifacts/v15/enc-raw-<时间>.json，并打印一份结论表。
仅读，不写设备。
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
FUNC_SEQ_READ = 0x13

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
        expected = crc16(buffer[offset : offset + length - 2])
        received = buffer[offset + length - 2] | (buffer[offset + length - 1] << 8)
        if expected != received:
            offset += 1
            continue
        frames.append({"func": buffer[offset + 1], "data": buffer[offset + 4 : offset + length - 2]})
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

    def exchange(func: int, data: bytes) -> dict | None:
        frame = encode(func, data)
        while device.read(5) is not None:
            pass
        for offset in range(0, len(frame), PAYLOAD):
            chunk = frame[offset : offset + PAYLOAD]
            device.write(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)))
            time.sleep(0.002)
        buffer = bytearray()
        deadline = time.perf_counter() + 0.8
        while time.perf_counter() < deadline:
            report = device.read(10)
            if report is None:
                continue
            buffer += report[1:] if report and report[0] == IN_ID else report
            frames = decode_stream(bytes(buffer))
            # 0x02 = ACK（设备拒绝时的应答），不能只认 0x12/0x13，否则拒绝会被记成"无应答"
            if frames:
                return frames[0]
        return None

    def seq_read(start: int, count: int) -> dict:
        reply = exchange(FUNC_SEQ_READ, bytes([(start >> 8) & 0xFF, start & 0xFF, (count >> 8) & 0xFF, count & 0xFF]))
        if reply is None:
            return {"start": hex(start), "error": "no reply"}
        if reply["func"] == 0x02:
            return {"start": hex(start), "error": ACK_TEXT.get(int.from_bytes(reply["data"][:2], "big"), "ACK 未知")}
        data = reply["data"]
        total = (data[2] << 8) | data[3]
        values = [(data[4 + i * 2] << 8) | data[5 + i * 2] for i in range(total)]
        return {"start": hex(start), "count": total, "values": values}

    def rand_read(addrs: list[int]) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        reply = exchange(FUNC_RAND_READ, payload)
        if reply is None:
            return {"addrs": [hex(a) for a in addrs], "error": "no reply"}
        if reply["func"] == 0x02:
            return {
                "addrs": [hex(a) for a in addrs],
                "error": ACK_TEXT.get(int.from_bytes(reply["data"][:2], "big"), "ACK 未知"),
            }
        data = reply["data"]
        entries = {}
        for offset in range(0, len(data), 4):
            addr = (data[offset] << 8) | data[offset + 1]
            raw = (data[offset + 2] << 8) | data[offset + 3]
            entries[hex(addr)] = raw
        return {"addrs": [hex(a) for a in addrs], "entries": entries}

    result: dict = {
        "capturedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "device": targets[0].get("product"),
        "info": seq_read(0x0000, 62),
        "preset118": seq_read(0x2000, 118),
        "single": {str(hex(addr)): rand_read([addr]) for addr in range(0x2076, 0x207C)},
        "legacySwitches": rand_read([0x2024, 0x2074]),
        "legacySwitchesSeq": seq_read(0x2024, 1),
        "customRgb": rand_read([0x2076, 0x2077, 0x2078]),
        "encTriple": rand_read([0x2079, 0x207A, 0x207B]),
    }

    info = result["info"].get("values") or [0] * 62
    model = "".join(chr((w >> 8) & 0xFF) + chr(w & 0xFF) for w in info[0:3]).rstrip("\x00")
    name = "".join(chr((w >> 8) & 0xFF) + chr(w & 0xFF) for w in info[3:11]).rstrip("\x00")
    firmware = ".".join(str(w) for w in info[11:15])
    result["identity"] = {"model": model, "name": name, "firmware": firmware}

    out_dir = ROOT / "artifacts" / "v15"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"enc-raw-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"设备: {result['device']} {model}/{name} 固件 {firmware}")
    print(f"信息区 62 项: {'OK' if 'values' in result['info'] else result['info']}")
    preset = result["preset118"]
    print(
        "预设区 118 项 (0x2000..0x2075): "
        + (f"OK count={preset.get('count')}" if "values" in preset else str(preset))
    )
    for addr, item in result["single"].items():
        print(f"  点读 {addr}: " + (f"raw={item['entries']}" if "entries" in item else item["error"]))
    print("旧开关 0x2024/0x2074 (随机读):", result["legacySwitches"])
    print("ENC 三项 0x2079-0x207B (随机读):", result["encTriple"])
    print("自定义 RGB 0x2076-0x2078 (随机读):", result["customRgb"])
    print("JSON:", out)
    device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

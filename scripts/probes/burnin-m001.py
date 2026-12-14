#!/usr/bin/env python3
"""M001 烤机（burn-in）：录音 + 放音常开、全部效果器开启，分相位加压，记录"设备什么时候不再应答"。

    python scripts/probes/burnin-m001.py --list-audio         # 只看音频端点
    python scripts/probes/burnin-m001.py --snapshot           # 只读设备状态（不写任何寄存器）
    python scripts/probes/burnin-m001.py --run --scale=1.0     # 正式烤机（约 28 min）
    python scripts/probes/burnin-m001.py --run --only=P0,P2 --scale=0.2
    python scripts/probes/burnin-m001.py --restore            # 按最近一次快照还原

为什么不用 Electron：卡死判据要看「请求出去多久没回应」，上位机那套 300 ms 写合并、
超时重试、看门狗宽限都是为界面体验服务的，会把设备真实的沉默时间抹平。这里用裸 HID
（tools/dfu/hidwin.py 的 ctypes 实现）直接发协议帧，每次请求的往返时延都是原始值。

为什么用 winmm 而不是 WebAudio：录音/放音要的是 USB 等时端点（ISO IN/OUT）真的在跑。
waveIn/waveOut 直接按设备名索引打开 M001 的「麦克风 / 耳机 (USB Audio Device)」，
不依赖任何上位机进程；缓冲区完成时刻就是音频通路的心跳。

判定口径（三个层次，分开记，因为固件挂死时三者表现不同）：
  1. HID 不再应答    —— 连续 3 次请求超时（读 300 ms / 写 1500 ms）
  2. 音频不再流动    —— 输出或输入缓冲区 1.5 s 没有完成
  3. 设备离开总线    —— SetupAPI 枚举不到 VID 0A67/PID 0010
只 1 死 = 固件主循环挂死但 USB 中断还活着（历史记录里最常见）；
1+2 一起死 = 整颗芯片停了；出现 3 = USB 掉线/复位。
"""

from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wt
import json
import math
import pathlib
import random
import statistics
import sys
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "dfu"))
import hidwin  # noqa: E402

VID = 0x0A67
PID = 0x0010
OUT_ID = 0x51
IN_ID = 0x11
PAYLOAD = 63

PRESET_START = 0x2000
PRESET_COUNT = 118

# ---- 开关地址（参数表 V0.5 / registers.ts） --------------------------------
ADDR = {
    "mic.mute": 0x2022,
    "mic.gain": 0x2023,
    "enc.OnOff": 0x2024,
    "enc.level": 0x2025,
    "eq.mode": 0x2026,
    "comp.Enable": 0x204A,
    "limit.Enable": 0x2051,
    "mic.level": 0x2057,
    "mic.sigMute": 0x2058,
    "hp.OnOff": 0x2059,
    "hp.gain": 0x205A,
    "ng.threshold": 0x205B,
    "noisegate.Enable": 0x2074,
    "drc3.Enable": 0x2075,
    "rgb.OnOff": 0x2072,
    "rgb.mode": 0x2073,
    "enc.useAdj": 0x2079,
}
EQ_ENABLE_ADDRS = [0x2027 + index * 5 for index in range(7)]

# 烤机要的"全部打开"：录音不静音、放音打开、降噪门/ENC/压缩/limiter/EQ 全开
ENABLE_WRITES = [
    ("mic.mute", 0),          # 录音（不静音）
    ("mic.sigMute", 0),       # 电平信号不静音
    ("hp.OnOff", 1),          # 放音 / 监听
    ("noisegate.Enable", 1),  # 降噪门
    ("enc.OnOff", 1),         # ENC
    ("comp.Enable", 1),       # 压缩器
    ("limit.Enable", 1),      # limiter
    ("drc3.Enable", 1),       # 三分频动态（长跑"全开"才有；上一轮矩阵里是关的）
]
EQ_MODE_PLAIN = 5  # 参数表默认「自定义」，7 段各自由 enable 控制


# ===========================================================================
# 协议层（与 device/proto 同源：UnitID=0x00，Len 含 6 B 开销，CRC-16/Modbus）
# ===========================================================================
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


def reports(frame: bytes) -> list[bytes]:
    chunks = []
    for offset in range(0, len(frame), PAYLOAD):
        chunk = frame[offset:offset + PAYLOAD]
        chunks.append(bytes([OUT_ID]) + chunk + bytes(PAYLOAD - len(chunk)))
    return chunks


def decode_stream(buffer: bytes) -> tuple[list[dict], int]:
    """返回 (帧列表, 已消费字节数)。补位零按 decodeStream 的规则静默丢。"""
    frames: list[dict] = []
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
        expected = crc16(buffer[offset:offset + length - 2])
        received = buffer[offset + length - 2] | (buffer[offset + length - 1] << 8)
        if expected != received:
            offset += 1
            continue
        frames.append(
            {
                "func": buffer[offset + 1],
                "data": buffer[offset + 4:offset + length - 2],
            }
        )
        offset += length
    return frames, offset


def latency_stats(values: list[float]) -> dict:
    """往返时延分布：卡死之前通常先看到 p95 抬头，这比"超时"更早报警。"""
    if not values:
        return {"count": 0}
    ordered = sorted(values)
    return {
        "count": len(ordered),
        "minMs": round(ordered[0], 2),
        "p50Ms": round(statistics.median(ordered), 2),
        "p95Ms": round(ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))], 2),
        "maxMs": round(ordered[-1], 2),
    }


class Link:
    """一条裸 HID 通道 + 协议请求；所有失败都只记账，不抛异常。"""
    def __init__(self, device: hidwin.HidDevice):
        self.device = device
        self.buffer = bytearray()
        self.lock = threading.RLock()
        self.counters = {
            "requests": 0,
            "ok": 0,
            "timeouts": 0,
            "ackBad": 0,
            "polluted": 0,
            "pushes": 0,
            "deviceGone": 0,
        }
        self.latencies: list[float] = []
        self.last_ok_at = time.perf_counter()
        self.last_error: dict | None = None
        self.gone = False

    # -- 低层 ------------------------------------------------------------
    def drain(self, quiet_ms: float = 3.0) -> int:
        dropped = 0
        self.buffer.clear()
        deadline = time.perf_counter() + quiet_ms / 1000.0
        while time.perf_counter() < deadline:
            if self.device.read(1) is None:
                break
            dropped += 1
        return dropped

    def _send(self, frame: bytes) -> None:
        chunks = reports(frame)
        for index, report in enumerate(chunks):
            self.device.write(report)
            # 报告之间留 2 ms（设备 OUT 只有 4 槽）；末报告后不必等，否则时延凭空 +2 ms
            if index < len(chunks) - 1:
                time.sleep(0.002)

    def _pump(self, deadline: float, want: int) -> tuple[list[dict], bool]:
        """读到达成。一旦解出目标功能码的完整帧就返回——不能等满超时，
        否则量到的是超时值而不是设备时延（第一轮实测因此全是 309 ms）。"""
        collected: list[dict] = []
        matched = False
        while time.perf_counter() < deadline:
            try:
                report = self.device.read(25)
            except OSError as error:
                # 1167 = ERROR_DEVICE_NOT_CONNECTED：设备从总线上掉了（复位/重枚举），不是"没应答"
                self.counters["deviceGone"] += 1
                self.last_error = {"reason": "device-gone", "detail": str(error)}
                self.gone = True
                return collected, False
            if report is None:
                continue
            report_size = PAYLOAD + 1
            offsets = range(0, len(report), report_size)
            # ReadFile can return several fixed-size HID reports in one buffer.
            # Each report contributes its payload, never its report ID.
            if len(report) % report_size == 0 and all(report[offset] == IN_ID for offset in offsets):
                for offset in offsets:
                    self.buffer.extend(report[offset + 1:offset + report_size])
            else:
                self.buffer.extend(report[1:] if report and report[0] == IN_ID else report)
            frames, consumed = decode_stream(bytes(self.buffer))
            if consumed:
                del self.buffer[:consumed]
            for frame in frames:
                # 0x10 是设备→主机的主动上报（固件在 0x2024/0x2025 变化后推），不是应答
                if frame["func"] == 0x10:
                    self.counters["pushes"] += 1
                    continue
                collected.append(frame)
                if frame["func"] == want:
                    matched = True
            if matched:
                break
        return collected, matched

    # -- 一次请求 --------------------------------------------------------
    def request(self, func: int, data: bytes, want: int, timeout_ms: float, retries: int = 0) -> dict:
        with self.lock:
            self.counters["requests"] += 1
            attempt = 0
            while True:
                attempt += 1
                self.drain()
                frame = encode(func, data)
                started = time.perf_counter()
                try:
                    self._send(frame)
                except OSError as error:
                    self.counters["timeouts"] += 1
                    reason = "device-gone" if "1167" in str(error) else "write-failed"
                    self.last_error = {"reason": reason, "detail": str(error)}
                    if reason == "device-gone":
                        self.gone = True
                        self.counters["deviceGone"] += 1
                        return {"ok": False, "reason": reason, "detail": str(error), "attempts": attempt}
                    if attempt > retries:
                        return {"ok": False, "reason": reason, "detail": str(error), "attempts": attempt}
                    time.sleep(0.05)
                    continue
                frames, matched = self._pump(started + timeout_ms / 1000.0, want)
                latency_ms = (time.perf_counter() - started) * 1000.0
                if self.gone:
                    return {"ok": False, "reason": "device-gone", "latencyMs": latency_ms, "attempts": attempt}
                reply = next((item for item in frames if item["func"] == want), None)
                if reply is not None:
                    self.counters["ok"] += 1
                    self.latencies.append(latency_ms)
                    self.last_ok_at = time.perf_counter()
                    return {
                        "ok": True,
                        "latencyMs": latency_ms,
                        "data": reply["data"],
                        "attempts": attempt,
                        "extra": len(frames) - 1,
                    }
                others = [item for item in frames if item["func"] != want]
                if others:
                    self.counters["polluted"] += 1
                if attempt <= retries:
                    continue
                self.counters["timeouts"] += 1
                self.last_error = {
                    "reason": "no-reply",
                    "wanted": f"0x{want:02X}",
                    "sawFuncs": [f"0x{item['func']:02X}" for item in frames][:6],
                    "attempts": attempt,
                }
                return {
                    "ok": False,
                    "reason": "no-reply",
                    "latencyMs": latency_ms,
                    "sawFuncs": [f"0x{item['func']:02X}" for item in frames][:6],
                    "attempts": attempt,
                }

    # -- 语义包装 --------------------------------------------------------
    def seq_read(self, start: int, count: int, timeout_ms: float = 300.0, retries: int = 0) -> dict:
        payload = bytes([(start >> 8) & 0xFF, start & 0xFF, (count >> 8) & 0xFF, count & 0xFF])
        result = self.request(0x13, payload, 0x13, timeout_ms, retries)
        if not result["ok"]:
            return result
        data = result["data"]
        if len(data) < 4:
            result["ok"] = False
            result["reason"] = "short-reply"
            return result
        total = (data[2] << 8) | data[3]
        words = [(data[4 + index * 2] << 8) | data[5 + index * 2] for index in range(min(total, (len(data) - 4) // 2))]
        result["start"] = start
        result["words"] = words
        return result

    def rand_read(self, addrs: list[int], timeout_ms: float = 300.0, retries: int = 0) -> dict:
        payload = b"".join(bytes([(addr >> 8) & 0xFF, addr & 0xFF]) for addr in addrs)
        result = self.request(0x12, payload, 0x12, timeout_ms, retries)
        if not result["ok"]:
            return result
        data = result["data"]
        result["words"] = [
            ((data[index * 4] << 8) | data[index * 4 + 1], (data[index * 4 + 2] << 8) | data[index * 4 + 3])
            for index in range(len(data) // 4)
        ]
        return result

    def rand_write(self, pairs: list[tuple[int, int]], timeout_ms: float = 3000.0, retries: int = 0) -> dict:
        payload = b"".join(
            bytes([(addr >> 8) & 0xFF, addr & 0xFF, (value >> 8) & 0xFF, value & 0xFF]) for addr, value in pairs
        )
        result = self.request(0x10, payload, 0x02, timeout_ms, retries)
        return self._with_ack(result)

    def seq_write(self, start: int, values: list[int], timeout_ms: float = 3000.0, retries: int = 0) -> dict:
        payload = (
            bytes([(start >> 8) & 0xFF, start & 0xFF, (len(values) >> 8) & 0xFF, len(values) & 0xFF])
            + b"".join(bytes([(value >> 8) & 0xFF, value & 0xFF]) for value in values)
        )
        result = self.request(0x11, payload, 0x02, timeout_ms, retries)
        return self._with_ack(result)

    def _with_ack(self, result: dict) -> dict:
        if not result["ok"]:
            return result
        data = result["data"]
        result["ack"] = (data[0] << 8) | data[1] if len(data) >= 2 else None
        if result["ack"] != 0:
            self.counters["ackBad"] += 1
        return result

    def stats(self) -> dict:
        return latency_stats(self.latencies[-4000:])


# ===========================================================================
# 音频层（winmm）：M001 的「麦克风」录入 + 「耳机」播放，两端都常开
# ===========================================================================
winmm = ctypes.WinDLL("winmm.dll", use_last_error=True)

MMSYSERR_NOERROR = 0
CALLBACK_NULL = 0x00000000
WAVE_FORMAT_PCM = 1
WHDR_DONE = 0x00000001
WHDR_PREPARED = 0x00000002
WAVE_MAPPER = -1

MAXPNAMELEN = 32


class WAVEFORMATEX(ctypes.Structure):
    _fields_ = [
        ("wFormatTag", wt.WORD),
        ("nChannels", wt.WORD),
        ("nSamplesPerSec", wt.DWORD),
        ("nAvgBytesPerSec", wt.DWORD),
        ("nBlockAlign", wt.WORD),
        ("wBitsPerSample", wt.WORD),
        ("cbSize", wt.WORD),
    ]


class WAVEHDR(ctypes.Structure):
    _fields_ = [
        ("lpData", ctypes.c_void_p),
        ("dwBufferLength", wt.DWORD),
        ("dwBytesRecorded", wt.DWORD),
        ("dwUser", ctypes.c_size_t),
        ("dwFlags", wt.DWORD),
        ("dwLoops", wt.DWORD),
        ("lpNext", ctypes.c_void_p),
        ("reserved", ctypes.c_size_t),
    ]


class WAVEOUTCAPSW(ctypes.Structure):
    _fields_ = [
        ("wMid", wt.WORD),
        ("wPid", wt.WORD),
        ("vDriverVersion", wt.UINT),
        ("szPname", wt.WCHAR * MAXPNAMELEN),
        ("dwFormats", wt.DWORD),
        ("wChannels", wt.WORD),
        ("wReserved1", wt.WORD),
        ("dwSupport", wt.DWORD),
    ]


class WAVEINCAPSW(ctypes.Structure):
    _fields_ = [
        ("wMid", wt.WORD),
        ("wPid", wt.WORD),
        ("vDriverVersion", wt.UINT),
        ("szPname", wt.WCHAR * MAXPNAMELEN),
        ("dwFormats", wt.DWORD),
        ("wChannels", wt.WORD),
        ("wReserved1", wt.WORD),
    ]


for name, restype, argtypes in (
    ("waveOutGetNumDevs", wt.UINT, []),
    ("waveInGetNumDevs", wt.UINT, []),
    ("waveOutGetDevCapsW", wt.UINT, [ctypes.c_size_t, ctypes.POINTER(WAVEOUTCAPSW), wt.UINT]),
    ("waveInGetDevCapsW", wt.UINT, [ctypes.c_size_t, ctypes.POINTER(WAVEINCAPSW), wt.UINT]),
    ("waveOutOpen", wt.UINT, [ctypes.POINTER(ctypes.c_void_p), wt.UINT, ctypes.POINTER(WAVEFORMATEX), ctypes.c_size_t, ctypes.c_size_t, wt.DWORD]),
    ("waveOutPrepareHeader", wt.UINT, [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveOutUnprepareHeader", wt.UINT, [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveOutWrite", wt.UINT, [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveOutReset", wt.UINT, [ctypes.c_void_p]),
    ("waveOutClose", wt.UINT, [ctypes.c_void_p]),
    ("waveInOpen", wt.UINT, [ctypes.POINTER(ctypes.c_void_p), wt.UINT, ctypes.POINTER(WAVEFORMATEX), ctypes.c_size_t, ctypes.c_size_t, wt.DWORD]),
    ("waveInPrepareHeader", wt.UINT, [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveInUnprepareHeader", wt.UINT, [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveInAddBuffer", wt.UINT, [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveInStart", wt.UINT, [ctypes.c_void_p]),
    ("waveInStop", wt.UINT, [ctypes.c_void_p]),
    ("waveInReset", wt.UINT, [ctypes.c_void_p]),
    ("waveInClose", wt.UINT, [ctypes.c_void_p]),
):
    fn = getattr(winmm, name)
    fn.restype = restype
    fn.argtypes = argtypes


def list_audio_devices() -> dict:
    outs = []
    for index in range(winmm.waveOutGetNumDevs()):
        caps = WAVEOUTCAPSW()
        if winmm.waveOutGetDevCapsW(index, ctypes.byref(caps), ctypes.sizeof(caps)) == MMSYSERR_NOERROR:
            outs.append({"index": index, "name": caps.szPname, "channels": caps.wChannels})
    ins = []
    for index in range(winmm.waveInGetNumDevs()):
        caps = WAVEINCAPSW()
        if winmm.waveInGetDevCapsW(index, ctypes.byref(caps), ctypes.sizeof(caps)) == MMSYSERR_NOERROR:
            ins.append({"index": index, "name": caps.szPname, "channels": caps.wChannels})
    return {"out": outs, "in": ins}


def find_device(entries: list[dict], needle: str) -> dict | None:
    for entry in entries:
        if needle.lower() in entry["name"].lower():
            return entry
    return None


def make_format(sample_rate: int, channels: int) -> WAVEFORMATEX:
    block_align = channels * 2
    return WAVEFORMATEX(
        wFormatTag=WAVE_FORMAT_PCM,
        nChannels=channels,
        nSamplesPerSec=sample_rate,
        nAvgBytesPerSec=sample_rate * block_align,
        nBlockAlign=block_align,
        wBitsPerSample=16,
        cbSize=0,
    )


class WaveOut:
    """持续播放：预生成 1 s 循环缓冲（幅度小，避免轰耳朵），40 ms × 4 个缓冲区轮转。"""

    def __init__(self, device_index: int, buffer_ms: int = 40, buffers: int = 4):
        self.device_index = device_index
        self.buffer_ms = buffer_ms
        self.count = buffers
        self.handle = ctypes.c_void_p()
        self.headers: list[WAVEHDR] = []
        self.buffers: list[ctypes.Array] = []
        self.format = None
        self.sample_rate = 0
        self.channels = 2
        self.last_complete_at = time.perf_counter()
        self.started_at = self.last_complete_at
        self.completions = 0
        self.underruns = 0
        self.running = False
        self.error: str | None = None
        self._thread: threading.Thread | None = None
        self._wave: bytes = b""

    def open(self) -> None:
        last_error = None
        for rate, channels in ((48000, 2), (44100, 2), (48000, 1), (44100, 1)):
            fmt = make_format(rate, channels)
            handle = ctypes.c_void_p()
            rc = winmm.waveOutOpen(ctypes.byref(handle), self.device_index, ctypes.byref(fmt), 0, 0, CALLBACK_NULL)
            if rc == MMSYSERR_NOERROR:
                self.handle = handle
                self.format = fmt
                self.sample_rate = rate
                self.channels = channels
                break
            last_error = f"waveOutOpen rc={rc} rate={rate} ch={channels}"
        else:
            raise RuntimeError(last_error or "waveOutOpen failed")
        self._wave = self._make_wave(1.0)
        size = int(self.sample_rate * self.buffer_ms / 1000.0) * self.channels * 2
        for _ in range(self.count):
            buf = ctypes.create_string_buffer(size)
            header = WAVEHDR()
            header.lpData = ctypes.cast(buf, ctypes.c_void_p)
            header.dwBufferLength = size
            header.dwFlags = 0
            if winmm.waveOutPrepareHeader(self.handle, ctypes.byref(header), ctypes.sizeof(header)) != MMSYSERR_NOERROR:
                raise RuntimeError("waveOutPrepareHeader failed")
            self.buffers.append(buf)
            self.headers.append(header)

    def _make_wave(self, seconds: float) -> bytes:
        rate = self.sample_rate
        channels = self.channels
        total = int(rate * seconds)
        data = bytearray(total * channels * 2)
        # 440 Hz 基音 + 低幅噪声：让 limiter/压缩器一直有信号可处理，但音量克制
        amp = 0.06
        noise = 0.01
        rng = random.Random(20261209)
        for index in range(total):
            tone = amp * math.sin(2 * math.pi * 440.0 * index / rate)
            sample = tone + noise * (rng.random() * 2 - 1)
            value = max(-32768, min(32767, int(sample * 32767)))
            packed = value.to_bytes(2, "little", signed=True)
            for channel in range(channels):
                data[(index * channels + channel) * 2:(index * channels + channel) * 2 + 2] = packed
        return bytes(data)

    def _fill(self, index: int, cursor: int) -> int:
        header = self.headers[index]
        size = header.dwBufferLength
        wave = self._wave
        chunk = wave[cursor:cursor + size]
        if len(chunk) < size:
            chunk += wave[:size - len(chunk)]
        ctypes.memmove(self.buffers[index], chunk, size)
        header.dwFlags &= ~WHDR_DONE
        rc = winmm.waveOutWrite(self.handle, ctypes.byref(header), ctypes.sizeof(header))
        if rc != MMSYSERR_NOERROR:
            self.error = f"waveOutWrite rc={rc}"
        return (cursor + size) % len(wave)

    def start(self) -> None:
        cursor = 0
        for index in range(self.count):
            cursor = self._fill(index, cursor)
        self.running = True
        self.started_at = time.perf_counter()
        self.last_complete_at = self.started_at
        self._thread = threading.Thread(target=self._loop, name="waveout", daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        while self.running:
            for index, header in enumerate(self.headers):
                if header.dwFlags & WHDR_DONE:
                    self.completions += 1
                    self.last_complete_at = time.perf_counter()
                    self._fill(index, 0)
            time.sleep(0.005)

    def silent_seconds(self) -> float:
        return time.perf_counter() - self.last_complete_at

    def stop(self) -> None:
        self.running = False
        if self._thread:
            self._thread.join(timeout=1.0)
        try:
            winmm.waveOutReset(self.handle)
        except Exception:  # noqa: BLE001 - 关设备时任何异常都不该打断收尾
            pass
        for header in self.headers:
            try:
                winmm.waveOutUnprepareHeader(self.handle, ctypes.byref(header), ctypes.sizeof(header))
            except Exception:  # noqa: BLE001
                pass
        try:
            winmm.waveOutClose(self.handle)
        except Exception:  # noqa: BLE001
            pass


class WaveIn:
    """持续录音：40 ms × 4 个缓冲区轮转，统计 RMS 与完成时刻（音频通路心跳）。"""

    def __init__(self, device_index: int, buffer_ms: int = 40, buffers: int = 4):
        self.device_index = device_index
        self.buffer_ms = buffer_ms
        self.count = buffers
        self.handle = ctypes.c_void_p()
        self.headers: list[WAVEHDR] = []
        self.buffers: list[ctypes.Array] = []
        self.format = None
        self.sample_rate = 0
        self.channels = 2
        self.last_complete_at = time.perf_counter()
        self.completions = 0
        self.rms_dbfs = -120.0
        self.peak_dbfs = -120.0
        self.running = False
        self.error: str | None = None
        self._thread: threading.Thread | None = None

    def open(self) -> None:
        last_error = None
        for rate, channels in ((48000, 2), (44100, 2), (48000, 1), (44100, 1)):
            fmt = make_format(rate, channels)
            handle = ctypes.c_void_p()
            rc = winmm.waveInOpen(ctypes.byref(handle), self.device_index, ctypes.byref(fmt), 0, 0, CALLBACK_NULL)
            if rc == MMSYSERR_NOERROR:
                self.handle = handle
                self.format = fmt
                self.sample_rate = rate
                self.channels = channels
                break
            last_error = f"waveInOpen rc={rc} rate={rate} ch={channels}"
        else:
            raise RuntimeError(last_error or "waveInOpen failed")
        size = int(self.sample_rate * self.buffer_ms / 1000.0) * self.channels * 2
        for _ in range(self.count):
            buf = ctypes.create_string_buffer(size)
            header = WAVEHDR()
            header.lpData = ctypes.cast(buf, ctypes.c_void_p)
            header.dwBufferLength = size
            if winmm.waveInPrepareHeader(self.handle, ctypes.byref(header), ctypes.sizeof(header)) != MMSYSERR_NOERROR:
                raise RuntimeError("waveInPrepareHeader failed")
            self.buffers.append(buf)
            self.headers.append(header)

    def start(self) -> None:
        for index in range(self.count):
            self._queue(index)
        rc = winmm.waveInStart(self.handle)
        if rc != MMSYSERR_NOERROR:
            raise RuntimeError(f"waveInStart rc={rc}")
        self.running = True
        self.last_complete_at = time.perf_counter()
        self._thread = threading.Thread(target=self._loop, name="wavein", daemon=True)
        self._thread.start()

    def _queue(self, index: int) -> None:
        header = self.headers[index]
        header.dwFlags &= ~WHDR_DONE
        header.dwBytesRecorded = 0
        rc = winmm.waveInAddBuffer(self.handle, ctypes.byref(header), ctypes.sizeof(header))
        if rc != MMSYSERR_NOERROR:
            self.error = f"waveInAddBuffer rc={rc}"

    def _measure(self, index: int) -> None:
        header = self.headers[index]
        length = int(header.dwBytesRecorded or header.dwBufferLength)
        if length < 2:
            return
        raw = bytes(self.buffers[index].raw[:length])
        samples = memoryview(raw).cast("h")
        if not len(samples):
            return
        total = 0
        peak = 0
        for value in samples:
            total += value * value
            if abs(value) > peak:
                peak = abs(value)
        rms = math.sqrt(total / len(samples)) / 32768.0
        self.rms_dbfs = 20 * math.log10(rms) if rms > 1e-7 else -120.0
        self.peak_dbfs = 20 * math.log10(peak / 32768.0) if peak else -120.0

    def _loop(self) -> None:
        while self.running:
            for index, header in enumerate(self.headers):
                if header.dwFlags & WHDR_DONE:
                    self.completions += 1
                    self.last_complete_at = time.perf_counter()
                    self._measure(index)
                    self._queue(index)
            time.sleep(0.005)

    def silent_seconds(self) -> float:
        return time.perf_counter() - self.last_complete_at

    def stop(self) -> None:
        self.running = False
        if self._thread:
            self._thread.join(timeout=1.0)
        try:
            winmm.waveInStop(self.handle)
            winmm.waveInReset(self.handle)
        except Exception:  # noqa: BLE001
            pass
        for header in self.headers:
            try:
                winmm.waveInUnprepareHeader(self.handle, ctypes.byref(header), ctypes.sizeof(header))
            except Exception:  # noqa: BLE001
                pass
        try:
            winmm.waveInClose(self.handle)
        except Exception:  # noqa: BLE001
            pass


class AudioRig:
    """音频两端 + 掉流检测。设备挂死时缓冲区会整段不再完成，这里就是那个心跳。"""

    def __init__(self, buffer_ms: int = 40, buffers: int = 4):
        self.buffer_ms = buffer_ms
        self.buffers = buffers
        self.out: WaveOut | None = None
        self.inn: WaveIn | None = None
        self.out_index: int | None = None
        self.in_index: int | None = None
        self.errors: list[str] = []

    def open(self) -> dict:
        devices = list_audio_devices()
        out = find_device(devices["out"], "USB Audio Device")
        inn = find_device(devices["in"], "USB Audio Device")
        if out is None:
            self.errors.append("找不到 M001 播放端点（耳机 (USB Audio Device)）")
        if inn is None:
            self.errors.append("找不到 M001 录音端点（麦克风 (USB Audio Device)）")
        info = {"out": out, "in": inn}
        if out is not None:
            self.out_index = out["index"]
            self.out = WaveOut(out["index"], self.buffer_ms, self.buffers)
            self.out.open()
            info["outFormat"] = f"{self.out.sample_rate} Hz / {self.out.channels} ch / 16 bit"
        if inn is not None:
            self.in_index = inn["index"]
            self.inn = WaveIn(inn["index"], self.buffer_ms, self.buffers)
            self.inn.open()
            info["inFormat"] = f"{self.inn.sample_rate} Hz / {self.inn.channels} ch / 16 bit"
        return info

    def start(self) -> None:
        if self.out is not None:
            self.out.start()
        if self.inn is not None:
            self.inn.start()

    def stop(self) -> None:
        if self.out is not None:
            self.out.stop()
        if self.inn is not None:
            self.inn.stop()

    def snapshot(self) -> dict:
        return {
            "outCompletions": self.out.completions if self.out else 0,
            "inCompletions": self.inn.completions if self.inn else 0,
            "outSilentMs": round(self.out.silent_seconds() * 1000) if self.out else None,
            "inSilentMs": round(self.inn.silent_seconds() * 1000) if self.inn else None,
            "inRmsDb": round(self.inn.rms_dbfs, 1) if self.inn else None,
            "inPeakDb": round(self.inn.peak_dbfs, 1) if self.inn else None,
            "outError": self.out.error if self.out else None,
            "inError": self.inn.error if self.inn else None,
        }

    def stalls(self, threshold_ms: int = 1500) -> list[str]:
        stalled = []
        if self.out is not None and self.out.silent_seconds() * 1000 > threshold_ms:
            stalled.append("out")
        if self.inn is not None and self.inn.silent_seconds() * 1000 > threshold_ms:
            stalled.append("in")
        return stalled


# ===========================================================================
# 常驻心跳：把"什么时候死的"钉到 interval 以内
# ===========================================================================
class Heartbeat:
    """独立线程每 2 s 发一次 4 字读（0.5 Hz），与相位负载无关。

    第一轮实测的教训：卡片死在"我只发过一次只读请求"之后，事后完全无法归因。
    有心跳就能拿到死亡前最后一段时延序列，并区分"先变慢后死"与"突然死"。
    """

    def __init__(self, burn: "BurnIn", interval: float = 2.0, failures: int = 3):
        self.burn = burn
        self.interval = interval
        self.failures = failures
        self.beats = 0
        self.fails = 0
        self.consecutive = 0
        self.last_ok_at = time.perf_counter()
        self.hang: dict | None = None
        self.running = False
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self.running = True
        self._thread = threading.Thread(target=self._loop, name="heartbeat", daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        while self.running:
            tick = time.perf_counter()
            link = self.burn.link
            if link is None:
                time.sleep(self.interval)
                continue
            result = link.seq_read(PRESET_START, 4, timeout_ms=300.0)
            self.beats += 1
            if result.get("ok"):
                self.consecutive = 0
                self.last_ok_at = time.perf_counter()
                self.burn.record("beat", n=self.beats, ok=True, latencyMs=round(result["latencyMs"], 1))
            else:
                self.fails += 1
                self.consecutive += 1
                silent = round((time.perf_counter() - self.last_ok_at) * 1000)
                self.burn.record(
                    "beat",
                    n=self.beats,
                    ok=False,
                    reason=result.get("reason"),
                    silentMs=silent,
                    consecutive=self.consecutive,
                    latencyMs=round(result["latencyMs"], 1) if result.get("latencyMs") else None,
                )
                if self.consecutive >= self.failures and self.hang is None:
                    self.hang = {
                        "kind": "hid",
                        "detectedAt": time.strftime("%H:%M:%S"),
                        "lastOkSilentMs": silent,
                        "consecutiveFails": self.consecutive,
                        "lastReason": result.get("reason"),
                        "beats": self.beats,
                    }
                    self.running = False
                    return
            time.sleep(max(0.05, self.interval - (time.perf_counter() - tick)))

    def stop(self) -> None:
        self.running = False
        if self._thread is not None:
            self._thread.join(timeout=2.0)


# ===========================================================================
# 设备存在性（第三层判据：是否离开 USB 总线）
# ===========================================================================
def device_present() -> bool:
    try:
        for item in hidwin.enumerate_hid():
            if not item.get("vid"):
                continue
            if int(item["vid"], 16) == VID and int(item["pid"], 16) == PID:
                return True
    except Exception:  # noqa: BLE001 - 枚举本身失败按"不在"记
        return False
    return False


# ===========================================================================
# 相位定义
# ===========================================================================
class Traffic:
    """相位里的 HID 流量生成器。rate 单位 Hz，0 表示不发。"""

    def __init__(self, kind: str, rate: float, **extra):
        self.kind = kind
        self.rate = rate
        self.extra = extra

    def describe(self) -> str:
        labels = {
            "none": "无 HID 流量",
            "seqread4": "0x13 连续读 0x2000×4",
            "seqread118": "0x13 连续读 0x2000×118（246 B / 4 报文）",
            "levelpoll": "0x12 单读 0x2057（旧版 50 Hz 电平轮询）",
            "randread6": "0x12 随机读 6 个地址（含 0x2023/0x205A 只读增益）",
            "write1": "0x10 写同值（0x2074=1，不改参数）",
            "seqwrite_eq": "0x11 连续写 EQ 7 段使能（同值）",
            "combo": "0x13×118 @10 Hz + 0x10 写同值 @8 Hz（模拟界面拖参数）",
            "soak": "恒定负载：0x13×118 @2 Hz + 0x10 写同值 @0.2 Hz",
        }
        text = f"{labels.get(self.kind, self.kind)} @ {self.rate:g} Hz" if self.rate else labels.get(self.kind, self.kind)
        return text

    def execute(self, link: Link, state: dict) -> dict | None:
        if self.kind == "none":
            return None
        if self.kind == "seqread4":
            return link.seq_read(PRESET_START, 4)
        if self.kind == "seqread118":
            return link.seq_read(PRESET_START, PRESET_COUNT)
        if self.kind == "levelpoll":
            return link.rand_read([ADDR["mic.level"]])
        if self.kind == "randread6":
            return link.rand_read([0x2023, 0x205A, 0x2057, 0x2058, 0x2024, 0x2074])
        if self.kind == "write1":
            # 写回设备当前值：不改变任何参数，只压"写路径"
            return link.rand_write([(ADDR["noisegate.Enable"], state.get("noisegate.Enable", 1))])
        if self.kind == "seqwrite_eq":
            return link.seq_write(EQ_ENABLE_ADDRS[0], [state.get(f"eq.enable{index}", 1) for index in range(7)])
        if self.kind == "combo":
            now = time.perf_counter()
            results = []
            if now - state.get("lastRead", 0) >= 1 / 10.0:
                state["lastRead"] = now
                results.append(link.seq_read(PRESET_START, PRESET_COUNT))
            if now - state.get("lastWrite", 0) >= 1 / 8.0:
                state["lastWrite"] = now
                # 用使能位自己当写目标：固件对 0x2025 有连带改写 ENC 三项的副作用，别拿它当锤子
                results.append(link.rand_write([(ADDR["noisegate.Enable"], state.get("noisegate.Enable", 1))]))
            if not results:
                return None
            return {"ok": all(item.get("ok") for item in results), "reason": results[-1].get("reason")}
        if self.kind == "soak":
            # 长跑用的恒定负载：每次调用固定读一次（节拍由相位循环给 2 Hz），写同值另按 5 s 门控
            now = time.perf_counter()
            results = [link.seq_read(PRESET_START, PRESET_COUNT)]
            if now - state.get("lastWrite", 0) >= 5.0:
                state["lastWrite"] = now
                results.append(link.rand_write([(ADDR["noisegate.Enable"], state.get("noisegate.Enable", 1))]))
            return {"ok": all(item.get("ok") for item in results), "reason": results[-1].get("reason")}
        raise ValueError(f"unknown traffic kind: {self.kind}")


PHASES = [
    {
        "id": "P0",
        "name": "idle-heartbeat",
        "desc": "全模块开启 + 录音/放音常开，只留 0.5 Hz 心跳（验证会不会自己死）",
        "seconds": 480,
        "audio": True,
        "traffic": Traffic("none", 0),
    },
    {
        "id": "P1",
        "name": "read-118w-2hz",
        "desc": "音频常开 + 2 Hz 全量回读（连接自检强度）",
        "seconds": 180,
        "audio": True,
        "traffic": Traffic("seqread118", 2.0),
    },
    {
        "id": "P2",
        "name": "level-poll-50hz",
        "desc": "音频常开 + 50 Hz 单读 0x2057（旧版电平轮询）",
        "seconds": 120,
        "audio": True,
        "traffic": Traffic("levelpoll", 50.0),
    },
    {
        "id": "P3",
        "name": "rand-read-10hz",
        "desc": "音频常开 + 10 Hz 随机读含只读增益（ADC 实时值）",
        "seconds": 120,
        "audio": True,
        "traffic": Traffic("randread6", 10.0),
    },
    {
        "id": "P4",
        "name": "write-same-1hz",
        "desc": "音频常开 + 1 Hz 写同值（写路径落 Flash 的嫌疑点）",
        "seconds": 180,
        "audio": True,
        "traffic": Traffic("write1", 1.0),
    },
    {
        "id": "P5",
        "name": "write-same-8hz",
        "desc": "音频常开 + 8 Hz 写同值（旧版写合并 120 ms 的帧率）",
        "seconds": 180,
        "audio": True,
        "traffic": Traffic("write1", 8.0),
    },
    {
        "id": "P6",
        "name": "write-same-8hz-noaudio",
        "desc": "关掉录音/放音 + 8 Hz 写同值（隔离音频的作用）",
        "seconds": 120,
        "audio": False,
        "traffic": Traffic("write1", 8.0),
    },
    {
        "id": "P7",
        "name": "seqwrite-eq",
        "desc": "音频常开 + 0.5 Hz 连续写 7 段 EQ 使能（同值）",
        "seconds": 120,
        "audio": True,
        "traffic": Traffic("seqwrite_eq", 0.5),
    },
    {
        "id": "P8",
        "name": "combo-drag",
        "desc": "音频常开 + 10 Hz 全量回读 + 8 Hz 写同值（等价界面一直拖参数）",
        "seconds": 240,
        "audio": True,
        "traffic": Traffic("combo", 0),
    },
]


# ===========================================================================
# 烤机主循环
# ===========================================================================
class BurnIn:
    def __init__(self, options: argparse.Namespace):
        self.options = options
        self.started = time.time()
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(self.started))
        self.tag = options.tag or stamp
        self.out_dir = ROOT / "artifacts" / f"burnin-{self.tag}"
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.jsonl = self.out_dir / "events.jsonl"
        self.jsonl.write_text("", encoding="utf-8")
        self.link: Link | None = None
        self.audio = AudioRig()
        self.state: dict = {}
        self.phases: list[dict] = []
        self.hangs: list[dict] = []
        self.snapshot_before: dict | None = None
        self.aborted = False
        self.scale = options.scale
        self.heartbeat: Heartbeat | None = None
        self._record_lock = threading.Lock()

    # -- 记账 ------------------------------------------------------------
    def record(self, kind: str, **payload) -> None:
        entry = {"ts": time.strftime("%H:%M:%S"), "elapsed": round(time.time() - self.started, 1), "kind": kind}
        entry.update(payload)
        with self._record_lock:
            with self.jsonl.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        if kind in ("phase", "hang", "recovery", "error", "enable", "audio", "probe", "progress"):
            detail = " ".join(f"{key}={value}" for key, value in payload.items() if key not in ("words",))
            print(f"[{entry['ts']}+{entry['elapsed']}s] {kind}: {detail}", flush=True)

    # -- 设备 ------------------------------------------------------------
    def open_link(self) -> None:
        targets = [
            item
            for item in hidwin.enumerate_hid()
            if item.get("vid") and int(item["vid"], 16) == VID and int(item["pid"], 16) == PID
        ]
        if not targets:
            raise RuntimeError("设备不在线（VID 0A67 / PID 0010 未枚举到 HID 接口）")
        self.device = hidwin.HidDevice(targets[0]["path"])
        self.link = Link(self.device)
        self.record("open", path=targets[0]["path"], inLen=targets[0].get("inLen"), outLen=targets[0].get("outLen"))

    def read_preset(self, retries: int = 3) -> list[int]:
        assert self.link is not None
        result = self.link.seq_read(PRESET_START, PRESET_COUNT, timeout_ms=600.0, retries=retries)
        if not result["ok"] or len(result.get("words", [])) != PRESET_COUNT:
            raise RuntimeError(f"预设区回读失败：{result.get('reason')} / {len(result.get('words', []))} 字")
        return result["words"]

    def snapshot(self) -> dict:
        words = self.read_preset()
        extra = {}
        result = self.link.rand_read([0x2076, 0x2077, 0x2078, 0x2079, 0x207A, 0x207B])
        if result["ok"]:
            extra = {f"0x{addr:04X}": value for addr, value in result["words"]}
        state = {name: words[addr - PRESET_START] for name, addr in ADDR.items() if PRESET_START <= addr < PRESET_START + PRESET_COUNT}
        for index, addr in enumerate(EQ_ENABLE_ADDRS):
            state[f"eq.enable{index}"] = words[addr - PRESET_START]
        return {"words": words, "state": state, "extra": extra, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}

    def enable_all(self) -> dict:
        """把烤机需要的开关写成"开"。只动这几个使能位，其他参数一律不碰。"""
        assert self.link is not None
        before = self.snapshot()
        # 换相位重跑时，基线要沿用最初那份原始状态，否则第二次的"原始值"已经被上一轮改过了
        baseline_dir = getattr(self.options, "baseline", "")
        if baseline_dir:
            source = pathlib.Path(baseline_dir) / "snapshot-before.json"
            self.snapshot_before = json.loads(source.read_text(encoding="utf-8"))
            self.record("baseline", source=str(source), state=self.snapshot_before["state"])
        else:
            self.snapshot_before = before
        (self.out_dir / "snapshot-before.json").write_text(
            json.dumps(self.snapshot_before, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        writes: list[tuple[int, int, int]] = []
        for name, value in ENABLE_WRITES:
            addr = ADDR[name]
            writes.append((addr, before["state"].get(name, 0), value))
        for index, addr in enumerate(EQ_ENABLE_ADDRS):
            writes.append((addr, before["state"].get(f"eq.enable{index}", 0), 1))
        writes.append((ADDR["eq.mode"], before["state"].get("eq.mode", EQ_MODE_PLAIN), EQ_MODE_PLAIN))

        changed = [item for item in writes if item[1] != item[2]]
        for addr, old, new in changed:
            result = self.link.rand_write([(addr, new)], retries=1)
            self.record(
                "enable",
                addr=f"0x{addr:04X}",
                was=old,
                now=new,
                ok=bool(result.get("ok")),
                ack=result.get("ack"),
                latencyMs=round(result["latencyMs"], 1) if result.get("latencyMs") else None,
            )
            time.sleep(0.15)
        after = self.snapshot()
        mismatch = [
            {"name": name, "want": value, "actual": after["state"].get(name)}
            for name, value in ENABLE_WRITES
            if after["state"].get(name) != value
        ]
        for index in range(7):
            if after["state"].get(f"eq.enable{index}") != 1:
                mismatch.append({"name": f"eq.enable{index}", "want": 1, "actual": after["state"].get(f"eq.enable{index}")})
        self.state = after["state"]
        (self.out_dir / "snapshot-after-enable.json").write_text(
            json.dumps(after, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        self.record("enable-verify", changed=len(changed), mismatch=mismatch)
        return {"changed": changed, "mismatch": mismatch, "state": after["state"]}

    # -- 探测 ------------------------------------------------------------
    def probe(self, timeout_ms: float = 300.0, retries: int = 2) -> dict:
        assert self.link is not None
        result = self.link.seq_read(PRESET_START, 4, timeout_ms=timeout_ms, retries=retries)
        return {"ok": bool(result.get("ok")), "reason": result.get("reason"), "latencyMs": result.get("latencyMs")}

    def recovery_probe(self, window_s: float = 30.0) -> dict:
        """卡死之后继续敲，看它会不会自己回来（历史记录：多数不会，必须拔插）。"""
        assert self.link is not None
        started = time.perf_counter()
        attempts = 0
        while time.perf_counter() - started < window_s:
            attempts += 1
            result = self.probe(timeout_ms=400.0, retries=0)
            present = device_present()
            if result["ok"]:
                seconds = round(time.perf_counter() - started, 1)
                self.record("recovery", result="recovered", seconds=seconds, attempts=attempts)
                return {"recovered": True, "seconds": seconds, "attempts": attempts}
            if not present:
                self.record("recovery", result="device-left-bus", seconds=round(time.perf_counter() - started, 1))
                return {"recovered": False, "leftBus": True, "seconds": round(time.perf_counter() - started, 1)}
            time.sleep(2.0)
        self.record("recovery", result="still-dead", seconds=window_s, attempts=attempts)
        return {"recovered": False, "leftBus": False, "seconds": window_s}

    # -- 单相位 ----------------------------------------------------------
    def run_phase(self, phase: dict) -> dict:
        assert self.link is not None
        seconds = max(5.0, phase["seconds"] * self.scale)
        traffic: Traffic = phase["traffic"]
        self.record("phase", event="start", id=phase["id"], name=phase["name"], seconds=round(seconds, 1), traffic=traffic.describe())

        # 音频按相位开关
        audio_on = bool(phase["audio"])
        if audio_on and self.audio.out is None:
            try:
                info = self.audio.open()
                self.audio.start()
                self.record("audio", event="start", **{key: value for key, value in info.items() if key in ("outFormat", "inFormat")})
            except Exception as error:  # noqa: BLE001
                self.record("error", where="audio-open", detail=str(error))
        elif not audio_on and self.audio.out is not None:
            self.audio.stop()
            self.audio.out = None
            self.audio.inn = None
            self.record("audio", event="stop")

        link = self.link
        counters_before = dict(link.counters)
        latency_before = len(link.latencies)
        audio_before = self.audio.snapshot()
        state = dict(self.state)
        state.setdefault("lastRead", 0.0)
        state.setdefault("lastWrite", 0.0)
        started = time.perf_counter()
        deadline = started + seconds
        interval = 1.0 / traffic.rate if traffic.rate > 0 else 0.0
        next_tick = started
        next_sample = started + 5.0
        next_progress = started + 60.0
        audio_stalled_since: float | None = None
        hang: dict | None = None
        heartbeat = self.heartbeat

        while time.perf_counter() < deadline and hang is None:
            now = time.perf_counter()
            if traffic.rate > 0:
                if now >= next_tick:
                    traffic.execute(link, state)
                    next_tick += interval
                    if now - next_tick > 2.0:  # 一轮请求比节拍还慢时重置节拍，不补发积压
                        next_tick = now
                else:
                    time.sleep(min(0.002, max(0.0, next_tick - now)))
            else:
                time.sleep(0.05)

            # 判死交给常驻心跳线程：它的连续失败次数就是唯一权威
            if heartbeat is not None and heartbeat.hang is not None:
                hang = dict(heartbeat.hang)
                hang["phase"] = phase["id"]
                hang["at"] = round(time.perf_counter() - started, 1)
                break

            now = time.perf_counter()
            stalled = self.audio.stalls()
            if stalled:
                if audio_stalled_since is None:
                    audio_stalled_since = now
                    self.record("audio", event="stall", phase=phase["id"], streams=stalled, snapshot=self.audio.snapshot())
                elif now - audio_stalled_since > 5.0:
                    hang = {"kind": "audio", "streams": stalled, "at": round(now - started, 1), "phase": phase["id"]}
            else:
                audio_stalled_since = None

            if now >= next_sample:
                next_sample = now + 5.0
                self.record("sample", phase=phase["id"], audio=self.audio.snapshot(), counters=dict(link.counters))

            if now >= next_progress:
                next_progress = now + 60.0
                self.record(
                    "progress",
                    phase=phase["id"],
                    elapsed=round(now - started),
                    requests=link.counters["requests"] - counters_before["requests"],
                    timeouts=link.counters["timeouts"] - counters_before["timeouts"],
                    beat=heartbeat.beats if heartbeat else None,
                    audio=self.audio.snapshot(),
                )

        elapsed = round(time.perf_counter() - started, 1)
        verdict = "ok"
        recovery = None
        if hang is not None:
            # 判死之后再看一眼音频与总线：区分"只有 HID 死"和"整颗芯片停"
            audio_state = self.audio.snapshot()
            present = device_present()
            hang.update(
                {
                    "phase": phase["id"],
                    "audio": audio_state,
                    "audioStalled": self.audio.stalls(),
                    "devicePresent": present,
                }
            )
            self.record("hang", cause=hang.get("kind"), **{key: value for key, value in hang.items() if key != "kind"})
            verdict = "hang"
            recovery = self.recovery_probe(self.options.recovery_s)
            hang["recovery"] = recovery
            self.hangs.append(hang)
            self.aborted = not recovery["recovered"]

        counters_after = dict(link.counters)
        audio_after = self.audio.snapshot()
        result = {
            "id": phase["id"],
            "name": phase["name"],
            "desc": phase["desc"],
            "traffic": traffic.describe(),
            "audio": audio_on,
            "requestedSeconds": round(seconds, 1),
            "elapsedSeconds": elapsed,
            "verdict": verdict,
            "hid": {
                "requests": counters_after["requests"] - counters_before["requests"],
                "ok": counters_after["ok"] - counters_before["ok"],
                "timeouts": counters_after["timeouts"] - counters_before["timeouts"],
                "ackBad": counters_after["ackBad"] - counters_before["ackBad"],
                "polluted": counters_after["polluted"] - counters_before["polluted"],
                "pushes": counters_after["pushes"] - counters_before["pushes"],
                "latency": latency_stats(link.latencies[latency_before:]),
            },
            "audioStats": {
                "outCompletions": audio_after["outCompletions"] - audio_before["outCompletions"],
                "inCompletions": audio_after["inCompletions"] - audio_before["inCompletions"],
                "inRmsDb": audio_after["inRmsDb"],
                "inPeakDb": audio_after["inPeakDb"],
                "outSilentMs": audio_after["outSilentMs"],
                "inSilentMs": audio_after["inSilentMs"],
                "errors": [text for text in (audio_after["outError"], audio_after["inError"]) if text],
            },
            "hang": hang,
            "recovery": recovery,
        }
        self.phases.append(result)
        self.record(
            "phase",
            event="end",
            id=phase["id"],
            verdict=verdict,
            elapsed=elapsed,
            requests=result["hid"]["requests"],
            timeouts=result["hid"]["timeouts"],
            latency=result["hid"]["latency"],
            audio=result["audioStats"],
        )
        return result

    # -- 收尾 ------------------------------------------------------------
    def restore(self) -> dict:
        """只回写"我改动过的那几个寄存器"，不碰用户的其它参数。"""
        if self.link is None or self.snapshot_before is None:
            return {"skipped": True, "reason": "没有基线快照"}
        probe = self.probe(timeout_ms=500.0, retries=1)
        if not probe["ok"]:
            self.record("error", where="restore", detail="设备无应答，跳过还原")
            return {"skipped": True, "reason": "设备无应答"}
        assert self.link is not None
        try:
            current = self.snapshot()
        except Exception as error:  # noqa: BLE001
            self.record("error", where="restore", detail=f"回读失败：{error}")
            return {"skipped": True, "reason": f"回读失败：{error}"}
        wanted = {**{name: self.snapshot_before["state"].get(name) for name, _ in ENABLE_WRITES}}
        for index in range(7):
            wanted[f"eq.enable{index}"] = self.snapshot_before["state"].get(f"eq.enable{index}")
        wanted["eq.mode"] = self.snapshot_before["state"].get("eq.mode")
        restore_writes = []
        for name, value in wanted.items():
            if value is None:
                continue
            addr = ADDR[name] if name in ADDR else EQ_ENABLE_ADDRS[int(name.split("enable")[1])]
            if current["state"].get(name) != value:
                restore_writes.append((addr, name, value))
        for addr, name, value in restore_writes:
            result = self.link.rand_write([(addr, value)], retries=1)
            self.record("restore", addr=f"0x{addr:04X}", name=name, value=value, ok=bool(result.get("ok")), ack=result.get("ack"))
            time.sleep(0.15)
        # ENC 三项与 RGB 三项不在 118 项预设区里，单独核对一次（固件对 0x2025 有连带改写）
        extra_writes = []
        for key, value in (self.snapshot_before.get("extra") or {}).items():
            actual = (current.get("extra") or {}).get(key)
            if actual is not None and actual != value:
                extra_writes.append((int(key, 16), key, value))
        for addr, name, value in extra_writes:
            result = self.link.rand_write([(addr, value)], retries=1)
            self.record("restore", addr=f"0x{addr:04X}", name=name, value=value, ok=bool(result.get("ok")), ack=result.get("ack"))
            time.sleep(0.15)
        after = self.snapshot()
        diff = [
            {"name": name, "want": value, "actual": after["state"].get(name)}
            for name, value in wanted.items()
            if value is not None and after["state"].get(name) != value
        ]
        extra_diff = [
            {"name": key, "want": value, "actual": after["extra"].get(key)}
            for key, value in (self.snapshot_before.get("extra") or {}).items()
            if after["extra"].get(key) != value
        ]
        (self.out_dir / "snapshot-after.json").write_text(json.dumps(after, ensure_ascii=False, indent=1), encoding="utf-8")
        self.record("restore-done", writes=len(restore_writes) + len(extra_writes), diff=diff + extra_diff)
        return {"writes": len(restore_writes) + len(extra_writes), "diff": diff + extra_diff}

    def save(self) -> dict:
        summary = {
            "tag": self.tag,
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(self.started)),
            "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "durationMin": round((time.time() - self.started) / 60.0, 2),
            "scale": self.scale,
            "audio": list_audio_devices(),
            "stateAtStart": self.snapshot_before["state"] if self.snapshot_before else None,
            "phases": self.phases,
            "hangs": self.hangs,
            "aborted": self.aborted,
            "restore": getattr(self, "restore_result", None),
        }
        (self.out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
        return summary


def write_report(summary: dict, out_dir: pathlib.Path) -> None:
    lines = [
        f"# M001 烤机结果（{summary['tag']}）",
        "",
        f"- 开始：{summary['startedAt']}　结束：{summary['finishedAt']}　总时长：{summary['durationMin']} min",
        f"- 结论：{'出现卡死（详见下表）' if summary['hangs'] else '全程无卡死'}",
        "",
        "## 相位结果",
        "",
        "| 相位 | 负载 | 时长 s | 请求 | 超时 | 时延 p50/p95/max (ms) | 音频完成 out/in | 判定 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for phase in summary["phases"]:
        latency = phase["hid"]["latency"]
        latency_text = f"{latency.get('p50Ms', '-')}/{latency.get('p95Ms', '-')}/{latency.get('maxMs', '-')}" if latency.get("count") else "-"
        audio = phase["audioStats"]
        lines.append(
            "| {} {} | {} | {} | {} | {} | {} | {}/{} | {} |".format(
                phase["id"],
                phase["name"],
                phase["traffic"],
                phase["elapsedSeconds"],
                phase["hid"]["requests"],
                phase["hid"]["timeouts"],
                latency_text,
                audio["outCompletions"],
                audio["inCompletions"],
                "卡死" if phase["verdict"] == "hang" else "正常",
            )
        )
    if summary["hangs"]:
        lines += ["", "## 卡死现场", ""]
        for hang in summary["hangs"]:
            lines.append(
                f"- {hang['phase']} @ {hang['at']} s：HID={hang['kind']}，"
                f"设备仍在总线={hang.get('devicePresent')}，音频={hang.get('audio')}，恢复={hang.get('recovery')}"
            )
    lines += ["", "## 开关状态", "", "```json", json.dumps(summary.get("stateAtStart"), ensure_ascii=False, indent=1), "```", ""]
    (out_dir / "report.md").write_text("\n".join(lines), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="M001 烤机测试")
    parser.add_argument("--list-audio", action="store_true", help="只列出音频端点")
    parser.add_argument("--snapshot", action="store_true", help="只读设备状态")
    parser.add_argument("--run", action="store_true", help="跑烤机")
    parser.add_argument("--restore", action="store_true", help="按最近一次快照还原开关")
    parser.add_argument("--scale", type=float, default=1.0, help="相位时长倍率")
    parser.add_argument("--only", type=str, default="", help="只跑指定相位，逗号分隔，如 P0,P2")
    parser.add_argument("--tag", type=str, default="", help="产物目录后缀")
    parser.add_argument("--recovery-s", type=float, default=30.0, help="卡死后观察恢复的窗口秒数")
    parser.add_argument("--no-audio", action="store_true", help="不打开录音/放音（只压 HID）")
    parser.add_argument("--baseline", type=str, default="", help="用这个目录的 snapshot-before.json 当还原基线")
    parser.add_argument("--soak", action="store_true", help="长跑模式：全开 + 恒定负载，跑 --seconds 秒")
    parser.add_argument("--seconds", type=float, default=7200.0, help="长跑时长（秒），默认 2 小时")
    parser.add_argument("--audio-wait", type=float, default=90.0, help="等音频端点的最长秒数")
    options = parser.parse_args()

    if options.list_audio:
        print(json.dumps(list_audio_devices(), ensure_ascii=False, indent=1))
        return 0

    if options.snapshot:
        burn = BurnIn(options)
        burn.open_link()
        data = burn.snapshot()
        print(json.dumps({"state": data["state"], "extra": data["extra"]}, ensure_ascii=False, indent=1))
        burn.device.close()
        return 0

    if options.restore:
        burn = BurnIn(options)
        dirs = sorted((ROOT / "artifacts").glob("burnin-*"), key=lambda path: path.stat().st_mtime)
        if not dirs:
            print("没有 burnin-* 目录")
            return 1
        source = dirs[-1]
        before = json.loads((source / "snapshot-before.json").read_text(encoding="utf-8"))
        print(f"用 {source.name} 的快照还原")
        burn.snapshot_before = before
        burn.state = before["state"]
        burn.tag = source.name.replace("burnin-", "") + "-restore"
        burn.open_link()
        print(json.dumps(burn.restore(), ensure_ascii=False, indent=1))
        burn.device.close()
        return 0

    if not options.run:
        parser.print_help()
        return 1

    burn = BurnIn(options)
    burn.record("boot", tag=burn.tag, scale=options.scale, only=options.only)
    burn.open_link()
    enabled = burn.enable_all()
    print("[enable] 开关状态：", json.dumps(enabled["state"], ensure_ascii=False), flush=True)
    if not options.no_audio:
        opened = None
        deadline = time.perf_counter() + options.audio_wait
        while time.perf_counter() < deadline:
            try:
                burn.audio.stop()
                burn.audio.out = None
                burn.audio.inn = None
                info = burn.audio.open()
                if info.get("out") is not None and info.get("in") is not None:
                    burn.audio.start()
                    time.sleep(1.0)
                    first = burn.audio.snapshot()
                    if first["outCompletions"] > 0 and first["inCompletions"] > 0:
                        burn.record("audio", event="ready", **info)
                        print("[audio] ", json.dumps(info, ensure_ascii=False), flush=True)
                        opened = info
                        break
                    burn.record("audio", event="retry", detail="缓冲区没有流动", snapshot=first)
                else:
                    burn.record("audio", event="retry", detail="端点未枚举到", errors=burn.audio.errors)
            except Exception as error:  # noqa: BLE001
                burn.record("audio", event="retry", detail=str(error))
            time.sleep(2.0)
        if opened is None:
            # 拔插后 Windows 重建音频端点要几秒到十几秒；等不到就别跑，宁可作废一轮
            burn.record("error", where="audio-open", detail=f"音频端点 {options.audio_wait:.0f} s 内没起来，放弃本轮")
            burn.audio.stop()
            burn.restore_result = {"skipped": True, "reason": "音频未就绪"}
            write_report(burn.save(), burn.out_dir)
            burn.device.close()
            return 5
    only = {item.strip().upper() for item in options.only.split(",") if item.strip()}
    burn.heartbeat = Heartbeat(burn, interval=2.0, failures=3)
    burn.heartbeat.start()
    try:
        if options.soak:
            burn.run_phase(
                {
                    "id": "SOAK",
                    "name": "soak-all-on",
                    "desc": "全部模块开启 + 录音/放音常开 + 恒定负载长跑",
                    "seconds": options.seconds,
                    "audio": True,
                    "traffic": Traffic("soak", 2.0),
                }
            )
        else:
            for phase in PHASES:
                if only and phase["id"].upper() not in only:
                    continue
                burn.run_phase(phase)
                if burn.aborted:
                    burn.record("abort", reason="设备未恢复，停止后续相位", phase=phase["id"])
                    break
    finally:
        if burn.heartbeat is not None:
            burn.heartbeat.stop()
        restore = None
        try:
            restore = burn.restore()
        except Exception as error:  # noqa: BLE001
            restore = {"error": str(error)}
        burn.audio.stop()
        burn.restore_result = restore
        summary = burn.save()
        write_report(summary, burn.out_dir)
        print(
            f"[done] 时长 {summary['durationMin']} min，相位 {len(summary['phases'])}，卡死 {len(summary['hangs'])}，"
            f"产物 {burn.out_dir}",
            flush=True,
        )
        burn.device.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

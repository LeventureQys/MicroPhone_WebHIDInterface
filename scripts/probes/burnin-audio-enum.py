"""列出 winmm 的波形输出/输入设备（含设备索引与名称），用于定位 M001 的音频端点。

    python scripts/probes/burnin-audio-enum.py
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt

winmm = ctypes.WinDLL("winmm.dll", use_last_error=True)

MAXPNAMELEN = 32
WAVE_FORMAT_QUERY = 0x0001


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


winmm.waveOutGetNumDevs.restype = wt.UINT
winmm.waveInGetNumDevs.restype = wt.UINT
winmm.waveOutGetDevCapsW.argtypes = [ctypes.c_size_t, ctypes.POINTER(WAVEOUTCAPSW), wt.UINT]
winmm.waveInGetDevCapsW.argtypes = [ctypes.c_size_t, ctypes.POINTER(WAVEINCAPSW), wt.UINT]


def main() -> int:
    outs = winmm.waveOutGetNumDevs()
    ins = winmm.waveInGetNumDevs()
    print(f"waveOut devices: {outs}")
    for index in range(outs):
        caps = WAVEOUTCAPSW()
        rc = winmm.waveOutGetDevCapsW(index, ctypes.byref(caps), ctypes.sizeof(caps))
        print(f"  out[{index}] rc={rc} name={caps.szPname!r} ch={caps.wChannels} formats=0x{caps.dwFormats:08X}")
    print(f"waveIn devices: {ins}")
    for index in range(ins):
        caps = WAVEINCAPSW()
        rc = winmm.waveInGetDevCapsW(index, ctypes.byref(caps), ctypes.sizeof(caps))
        print(f"  in[{index}] rc={rc} name={caps.szPname!r} ch={caps.wChannels} formats=0x{caps.dwFormats:08X}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

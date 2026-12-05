"""Build, unpack and exercise the offline x64 release before making it visible."""
import argparse
from contextlib import closing
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from uuid import uuid4
import zipfile


ROOT = Path(__file__).resolve().parents[1]


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def smoke_process(args, app, env, timeout):
    # 终止超时的测试进程树，以免子进程继续占用待清理的 DLL。
    with subprocess.Popen(args, cwd=app, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as child:
        try:
            output, _ = child.communicate(timeout=timeout)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            if child.poll() is None:
                subprocess.run(["taskkill.exe", "/PID", str(child.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            raise
        if child.returncode:
            raise RuntimeError(f"{Path(args[0]).name} 退出码 {child.returncode}\n"
                               + output[-5000:].decode("utf-8", errors="replace"))


def verify_package(archive, work):
    extracted = work / "unpacked"
    with zipfile.ZipFile(archive) as bundle:
        bundle.extractall(extracted)
    app = extracted / archive.stem
    voice = app / "tools/voice"
    for name in ("小唐.exe", "小唐-调试台.exe"):
        if not (app / name).is_file():
            raise RuntimeError(f"离线包缺少 {name}")
    student = read_json(voice / "data/manifest.json")["student"]
    model = voice / "models/student" / student["file"]
    if (read_json(voice / "config.json")["model"] != model.name
            or model.stat().st_size != student["size"] or sha256(model) != student["sha256"]):
        raise RuntimeError("包内模型或配置与当前训练清单不一致")

    database = voice / "data/relative-tuning.sqlite"
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",) or not db.execute("SELECT 1 FROM cases LIMIT 1").fetchone():
            raise RuntimeError("包内调音案例库校验失败")

    env = os.environ.copy()
    for key in ("ELECTRON_RUN_AS_NODE", "ELECTRON_RENDERER_URL", "NODE_OPTIONS", "NODE_PATH",
                "PYTHONHOME", "PYTHONPATH", "MICSTUDIO_VOICE_EXECUTOR_TOKEN", "MICSTUDIO_VOICE_UI"):
        env.pop(key, None)
    env["MICSTUDIO_USER_DATA"] = str(work / "userdata")
    screenshot = work / "studio.png"
    smoke_process([app / "runtime/electron/electron.exe", ".", "--no-sandbox", f"--screenshot={screenshot}"],
                  app, env, 60)
    if not screenshot.is_file() or not screenshot.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"):
        raise RuntimeError("工作台启动截图校验失败")

    log_dir = app / "artifacts/voice"
    cases = [
        ("风扇的底噪再压一点", {"enc.OnOff": 1, "enc.Level": 1}, []),
        ("把我的声音调的阴沉一点", {}, [(6, "gain", -1), (7, "gain", -1.5)]),
    ]
    for text, expected_params, expected_bands in cases:
        previous = set(log_dir.glob("turn-*.jsonl"))
        smoke_process([app / "runtime/node/node.exe", "--import", "./tools/voice/register-loader.mjs",
                       "./scripts/voice-mvp.mjs", "--no-tts", "--text", text], app, env, 180)
        new_logs = set(log_dir.glob("turn-*.jsonl")) - previous
        if len(new_logs) != 1:
            raise RuntimeError(f"语音测试未生成本次调参记录：{text}")
        turn = json.loads(new_logs.pop().read_text(encoding="utf-8").splitlines()[-1])
        command = turn.get("command") or {}
        writes = {w["param"]: w["value"] for w in command["writes"]}
        bands = sorted((w["band"], w["field"], w["value"]) for w in command["bandWrites"])
        if (turn.get("text") != text or turn.get("sink") != "vdevice" or turn.get("readback_ok") is not True
                or command.get("status") != "applied" or writes != expected_params or bands != expected_bands):
            raise RuntimeError(f"虚拟 M001 写入或回读不符合预期：{text} {command}")
    print(f"已验证工作台启动、{model.name}、案例库及虚拟 M001 的降噪和阴沉音色回读。", flush=True)


def publish(options):
    output = options.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    # 构建、验收、发布在同一卷进行。只有最后一次目录重命名才会出现正式产物。
    # 交付文件继承输出目录的 Windows 访问权限。
    work = output / (".publishing-" + uuid4().hex[:12])
    work.mkdir()
    try:
        powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        args = [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                ROOT / "scripts/dist-voice-mvp.ps1", "-OutputDirectory", work]
        if options.version:
            args += ["-Version", options.version]
        if options.student_run:
            args += ["-StudentRun", options.student_run.resolve(strict=True)]
        subprocess.run(args, cwd=ROOT, check=True)
        archive, = work.glob("*.zip")
        print("正在解压并验证交付包…", flush=True)
        verify_package(archive, work)
        checksum = archive.with_suffix(".zip.sha256")
        if checksum.read_text(encoding="ascii").strip() != f"{sha256(archive)}  {archive.name}":
            raise RuntimeError("ZIP 的 SHA256 校验失败")

        ready = work / "ready"
        ready.mkdir()
        archive.rename(ready / archive.name)
        checksum.rename(ready / checksum.name)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        final = output / f"{archive.stem}-{stamp}"
        ready.rename(final)
    finally:
        if work.resolve().parent != output or work.is_junction() or work.is_symlink():
            raise RuntimeError("临时目录路径已变化")
        shutil.rmtree(work)
    return final / archive.name


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="一键发布 Windows x64 小唐离线包")
    parser.add_argument("--output", type=Path, default=ROOT / "release", help="发布目录")
    parser.add_argument("--version", help="指定小唐发布版本，如 1.0.4")
    parser.add_argument("--student-run", type=Path, help="使用指定训练目录的量化模型和训练记录生成离线包")
    options = parser.parse_args()
    try:
        artifact = publish(options)
    except (OSError, ValueError, RuntimeError, sqlite3.Error, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        sys.exit(f"发布失败：{error}")
    print(f"发布完成。可分发的 ZIP 位于\n{artifact}\n校验文件位于同一目录。")

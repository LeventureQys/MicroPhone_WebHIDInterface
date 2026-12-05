import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

RUN = Path(__file__).resolve().parent
VOICE = RUN.parents[2]
ROOT = VOICE.parents[1]
P3 = VOICE / "语料补充计划/三期交付"
M3 = VOICE / "train/out/m001-semantic-tuning-v3/formal"
NODE = Path(os.environ["USERPROFILE"]) / ".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"

def read(path):
    return [json.loads(l) for l in path.read_text(encoding="utf8").splitlines() if l.strip()]

def write(path, rows):
    path.write_text("".join(json.dumps(r,ensure_ascii=False,separators=(",",":"))+"\n" for r in rows), encoding="utf8",newline="\n")

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def batch(tool, cases):
    with tempfile.TemporaryDirectory() as root:
        src, dst = Path(root)/"input.json", Path(root)/"result.json"
        src.write_text(json.dumps(cases, ensure_ascii=False),encoding="utf8")
        subprocess.run([str(NODE),"--disable-warning=ExperimentalWarning","--disable-warning=MODULE_TYPELESS_PACKAGE_JSON","--import","./tools/voice/register-loader.mjs",str(P3/"tools"/tool),str(src),str(dst)],cwd=ROOT,check=True)
        data = json.loads(dst.read_text(encoding="utf8"))
    if data.get("errors") or any(r.get("error") for r in data["results"]):
        raise ValueError("执行器或频响计算错误")
    return data["results"]

def factory():
    return {k:v["default"] for k,v in json.loads((VOICE/"schema/targets.json").read_text(encoding="utf8"))["paramSpecs"].items()}

def tune(target, direction="more"):
    return dict(kind="tune",target=target,direction=direction,strength="slight")

def eq_at(hz,direction):
    return dict(kind="eq",centerHz=hz,field="gain",direction=direction,strength="slight")

def ok(ops, say):
    return dict(v=1,status="ok",ops=ops,say=say,confidence=1)

def no():
    return dict(v=1,status="unsupported",ops=[],say="这次保持原设置",confidence=1)

def ask():
    return dict(v=1,status="clarify",ops=[],say="",question="想改厚度、亮度还是动态？",confidence=0.5)

def body():
    return dict(kind="eq",band=3,field="gain",direction="more",strength="slight")

def stable(active):
    return ([] if active else [dict(kind="toggle",target="compression",on=True)])+[tune("compression")]

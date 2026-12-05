"""Read back two successive text commands using the real pipeline and an isolated dry sink."""
import argparse
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


OUT = Path(__file__).resolve().parent
REPO = OUT.parents[2]
NODE = Path.home() / ".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
SERVER = """
import {createExecutor} from './tools/voice/executor.mjs';
import {createDrySink} from './tools/voice/sinks/dry.mjs';
const sink = createDrySink();
await sink.write({writes:[
  {param:'comp.Enable',value:1},{param:'comp.Threshold',value:-18},
  {param:'comp.Rate',value:4},{param:'comp.MakeUpGain',value:6}
],bandWrites:[{band:3,field:'gain',value:0},{band:3,field:'type',value:1},{band:3,field:'freq',value:100}]});
const {server} = createExecutor({sink:'dry', sinkInstance:sink, logDir:process.env.MICSTUDIO_PROBE_LOG_DIR});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
"""
PAIRS = [
    ("低音", "请你把低音调低一点", "请你把低音调高一点", {"eq.band3.gain": -2}),
    ("音量", "音量调低一点", "音量调高一点", {"comp.MakeUpGain": -1.5}),
    ("压缩", "把压缩减弱一点", "把压缩增强一点", {"comp.Threshold": 3, "comp.Rate": -1}),
    ("保护", "别动低音，只把音量调低一点", "别动低音，只把音量调高一点", {"comp.MakeUpGain": -1.5}),
]


def readback(source, name):
    source = source.resolve()
    voice = source / "tools/voice"
    sys.path.insert(0, str(voice))
    os.chdir(source)
    from pipeline import Pipeline, Options
    checks = []
    with tempfile.TemporaryDirectory() as logs:
        for family, down, up, expected in PAIRS:
            for reverse in (False, True):
                proc = subprocess.Popen([str(NODE), "--no-warnings", "--import", "./tools/voice/register-loader.mjs",
                                         "--input-type=module", "-e", SERVER], cwd=source, stdout=subprocess.PIPE,
                                        text=True, encoding="utf8", env={**os.environ, "MICSTUDIO_PROBE_LOG_DIR": logs})
                try:
                    port = int(proc.stdout.readline().strip())
                    # Only exercise the deterministic path. It is the same path taken ahead of the model.
                    options = Options(sink="dry", executor=f"http://127.0.0.1:{port}", no_llm=True, no_tts=True)
                    app = Pipeline(options, log_dir=logs)
                    assert app.prepare() is None
                    initial = app.executor.state()["params"]
                    turns = []
                    for text, sign in ((up, -1), (down, 1)) if reverse else ((down, 1), (up, -1)):
                        before = app.executor.state()["params"]
                        with contextlib.redirect_stdout(io.StringIO()):
                            app.run_turn(text=text)
                        after = app.executor.state()["params"]
                        diff = {key: round(after[key]-val, 6) for key, val in before.items() if after[key] != val}
                        target = {key: sign*val for key, val in expected.items()}
                        record = app.last_record
                        turns.append(dict(text=text, route=record.get("route"), modelMs=record.get("llm_ms"),
                                          ops=(record.get("plan") or {}).get("ops"), diff=diff,
                                          expected=target, passed=diff == target))
                    checks.append(dict(family=family, reverse=reverse, turns=turns, returnedToStart=initial == after))
                finally:
                    proc.terminate()
                    proc.wait(timeout=10)
    meta = {path: hashlib.sha256((voice/path).read_bytes()).hexdigest() for path in
            ("parser.py", "lexicons/zh.json", "executor.mjs")}
    (OUT/f"routes-{name}.json").write_text(json.dumps(dict(source=str(source), hashes=meta, checks=checks),
                                                     ensure_ascii=False, indent=2), encoding="utf8")
    print(name, sum(t["passed"] for g in checks for t in g["turns"]), "/", 2*len(checks))


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("source", type=Path)
    args.add_argument("name")
    a = args.parse_args()
    readback(a.source, a.name)

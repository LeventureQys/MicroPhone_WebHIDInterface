"""Compare the generated L1 plan with the plan selected by the real text dispatcher."""
import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen

OUT = Path(__file__).resolve().parent
sys.path.insert(0, str(Path("tools/voice").resolve()))
from pipeline import ExecutorClient, ExecutorError, Options, Pipeline


def fixture(url, state=None):
    body = None if state is None else json.dumps(state).encode()
    with urlopen(Request(url, data=body), timeout=8) as response:
        return json.load(response)


def difference(before, after):
    return {key: round(after[key] - value, 6) for key, value in before.items() if after[key] != value}


class FrozenAnswer:
    def __init__(self, case):
        self.case = case
        self.requested = False

    def plan(self, text, state):
        assert text == self.case["text"]
        assert state == self.case["state"]
        self.requested = True
        return self.case["model"]["plan"]


def run(case, route_through_app, executor, url, log_dir):
    before = case["state"]
    assert fixture(url, before)["state"] == before
    supplied = FrozenAnswer(case)
    record = {}
    app = None
    proposed = case["model"]["plan"]
    result = {}
    confirmation = None
    try:
        if route_through_app:
            app = Pipeline(Options(sink="dry", no_tts=True), llm=supplied, executor=executor,
                           log_dir=log_dir, wav_dir=log_dir)
            app.llm_available = True
            result, _ = app._dispatch(record, case["text"])
            proposed = record.get("plan")
        elif proposed is not None:
            result = executor.post("/apply", {**proposed, "text": case["text"]})
    except ExecutorError as exc:
        if app:
            app._note_failure(exc, record)
            proposed = record.get("plan")
        result = {"command": (exc.detail or {}).get("command", {}), "error": exc.code}
    first = fixture(url)
    command = (result or {}).get("command", {})
    error = (result or {}).get("error")
    default_status = "invalid" if not route_through_app and proposed is None else "no_command"
    status = command.get("status") or ("error" if error else default_status)
    token = command.get("confirmToken")
    if token and case["label"].startswith("confirm"):
        try:
            if app:
                reply, _ = app._dispatch({}, "确认", confirmation_only=True)
            else:
                reply = executor.post("/apply", {**proposed, "text": case["text"], "confirmToken": token})
            confirmation = (reply or {}).get("command", {}).get("status")
        except ExecutorError as exc:
            confirmation = exc.code
    final = fixture(url)
    plan = proposed and {key: value for key, value in proposed.items()
                         if key not in ("text", "stateBasis", "studioTarget")}
    return dict(plan=plan, route=record.get("route"), modelRequested=supplied.requested,
                status=status, error=error, confirmation=confirmation,
                say=command.get("say"), tone=command.get("tone"),
                firstWrites=first["writes"], firstDelta=difference(before, first["state"]),
                writes=final["writes"], delta=difference(before, final["state"]))


data = json.loads((OUT / "predictions.json").read_text())
with TemporaryDirectory(prefix="micstudio-r4-natural-audit-") as work:
    with (OUT / "executor.log").open("w") as diagnostic_log:
        proc = subprocess.Popen(
            ["node", "--no-warnings", "--import", "./tools/voice/register-loader.mjs",
             str(OUT / "executor.mjs"), work],
            stdout=subprocess.PIPE, stderr=diagnostic_log, text=True,
        )
        try:
            ports = json.loads(proc.stdout.readline())
            executor = ExecutorClient(f"http://127.0.0.1:{ports['app']}")
            url = f"http://127.0.0.1:{ports['fixture']}"
            with open(os.devnull, "w") as silent, contextlib.redirect_stdout(silent):
                for case in data["cases"]:
                    case["modelReadback"] = run(case, False, executor, url, work)
                    case["agentReadback"] = run(case, True, executor, url, work)
        finally:
            proc.terminate()
            proc.wait(timeout=10)
(OUT / "readback.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
print(f"Replayed {len(data['cases'])} cases through model and app.")

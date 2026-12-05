"""Evaluate a GGUF using the Studio request, independently of rules, ASR and hardware."""
import argparse
import json
import os
import random
import socket
import sqlite3
import subprocess
import sys
import time
import tempfile
from pathlib import Path

VOICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(VOICE))
from llm import PlanClient
from normalize import normalize


def rows(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def evaluate(client, relative=None, acceptance=None, *, acceptance_only=False):
    specs = json.loads((VOICE / "schema/targets.json").read_text(encoding="utf-8"))["paramSpecs"]
    state = {key: spec["default"] for key, spec in specs.items()}
    legacy = random.Random(20261201).sample(rows(VOICE / "data/holdout.jsonl"), 24)
    results = []
    groups = [] if acceptance_only else [("advanced", rows(VOICE / "eval/tuning-holdout.zh.jsonl")), ("legacy", legacy)]
    if relative:
        cases = rows(relative)
        groups += [(name, [row for row in cases if row["family"].startswith("条件-") == conditional])
                   for name, conditional in [("conditional", True), ("listening", False)]]
    if acceptance:
        groups.append(("acceptance", rows(acceptance)))
    for group, cases in groups:
        for row in cases:
            expected = row["plan"]
            actual = client.plan(normalize(row["text"]), row.get("state", state))
            exact = bool(actual and expected["status"] == actual["status"] and expected["ops"] == actual["ops"])
            results.append(dict(group=group, id=row.get("id"), text=row["text"], expected=expected, actual=actual, exact=exact))
    return results


def evaluate_pipeline(client, relative):
    from pipeline import ExecutorClient, Options, Pipeline

    results = []
    database = VOICE / "data/relative-tuning.sqlite"
    with tempfile.TemporaryDirectory() as work, sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as db:
        node = os.environ.get("NODE_EXE", "node")
        command = [node, "--import", (VOICE / "register-loader.mjs").as_uri(), str(VOICE / "eval/relative-sink.mjs"), work]
        with socket.socket() as bridge, socket.socket() as control:
            for probe in (bridge, control):
                probe.bind(("127.0.0.1", 0))
                command.append(str(probe.getsockname()[1]))
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                              encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW) as sink:
            try:
                executor = ExecutorClient("http://127.0.0.1:" + str(int(sink.stdout.readline())))
                pipeline = Pipeline(Options(no_tts=True, no_llm=client is None, sink="vdevice"),
                                    llm=client, executor=executor, log_dir=work)
                pipeline.llm_available = client is not None
                for row in rows(relative):
                    if "expectedState" in row:
                        expected_state, outcome = row["expectedState"], row["outcome"]
                    else:
                        serialized, outcome = db.execute("SELECT after_state,outcome FROM cases WHERE id=?",
                                                         (int(row["id"].split("-")[-1]),)).fetchone()
                        expected_state = json.loads(serialized)
                    print(json.dumps(row["state"]), file=sink.stdin, flush=True)
                    if sink.stdout.readline().strip() != "ready":
                        raise RuntimeError("无法载入测试快照")
                    if executor.state()["params"] != row["state"]:
                        raise RuntimeError("虚拟设备起始回读与测试种子不符")
                    response = pipeline.run_turn(text=row["text"]) or {}
                    command = response.get("command") or pipeline.last_record.get("command") or {}
                    status = {"unchanged": "applied", "clarify": "rejected", "unsupported": "rejected"}.get(outcome, outcome)
                    observed = executor.state()["params"]
                    if expected_state.keys() != observed.keys():
                        raise ValueError("预期与实测快照字段集不一致")
                    differences = {key: [value, observed.get(key)] for key, value in expected_state.items()
                                   if observed.get(key) != value}
                    results.append(dict(id=row["id"], text=row["text"], route=pipeline.last_record.get("route"),
                                        expected=status, actual=command.get("status"), differences=differences,
                                        exact=not differences and status == command.get("status")))
            finally:
                sink.stdin.close()
                sink.wait(timeout=15)
    return results


def main():
    args = argparse.ArgumentParser()
    args.add_argument("model", type=Path)
    args.add_argument("report", type=Path)
    args.add_argument("--relative", type=Path, help="带真实工程量快照的留出 JSONL")
    args.add_argument("--acceptance", type=Path, help="独立验收快照 JSONL")
    args.add_argument("--acceptance-only", action="store_true", help="仅运行专项模型验收")
    args.add_argument("--pipeline", action="store_true", help="额外逐项验证语音流水线执行后的 72 项参数")
    args.add_argument("--pipeline-only", action="store_true", help="单独复测完整流水线")
    args = args.parse_args()
    if args.acceptance_only and (not args.acceptance or args.relative or args.pipeline or args.pipeline_only):
        args.error("--acceptance-only 需要单独指定 --acceptance")
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    client = PlanClient(base_url=f"http://127.0.0.1:{port}", prompt_mode="system",
                        include_full_snapshot=True, timeout_s=90)
    model = args.model.resolve(strict=True)
    command = [str(VOICE / "models/llama/llama-server.exe"), "-m", str(model), "--host", "127.0.0.1",
               "--port", str(port), "-c", "4096", "-np", "1", "-t", "8", "--jinja",
               "--reasoning-budget", "0", "--chat-template-kwargs", '{"enable_thinking":false}', "-ngl", "0"]
    args.report.parent.mkdir(parents=True, exist_ok=True)
    with args.report.with_suffix(".server.log").open("wb") as log:
        proc = subprocess.Popen(command, stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            for _ in range(180):
                if proc.poll() is not None:
                    raise RuntimeError(f"llama-server exited {proc.returncode}")
                if client.available():
                    break
                time.sleep(0.5)
            else:
                raise RuntimeError("llama-server startup timeout")
            results = [] if args.pipeline_only else evaluate(client, args.relative, args.acceptance,
                                                              acceptance_only=args.acceptance_only)
            pipeline_results = []
            if args.pipeline or args.pipeline_only:
                for group, path in [("holdout", args.relative), ("acceptance", args.acceptance)]:
                    if path:
                        pipeline_results += [dict(group=group, **row) for row in evaluate_pipeline(client, path)]
        finally:
            proc.terminate()
            proc.wait(timeout=15)
    scores = {group: [sum(r["exact"] for r in results if r["group"] == group),
                      sum(r["group"] == group for r in results)] for group in dict.fromkeys(r["group"] for r in results)}
    report = dict(model=model.name, systemSha256=client.system_sha256, exact=scores, results=results)
    if pipeline_results:
        scores["pipeline"] = [sum(r["exact"] for r in pipeline_results), len(pipeline_results)]
        report["pipeline"] = pipeline_results
    args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
    print(scores)


if __name__ == "__main__":
    main()

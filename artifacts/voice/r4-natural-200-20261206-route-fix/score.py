"""Grade plans and simulated writes against the frozen intent of each utterance."""
from collections import Counter, defaultdict
import csv
import hashlib
import json
from pathlib import Path
import re
import sys

OUT = Path(__file__).resolve().parent
VOICE = Path("tools/voice")
sys.path.insert(0, str(VOICE.resolve()))
from normalize import normalize

LOW = {"eq.band3.gain", "eq.band4.gain"}
HIGH = {"eq.band6.gain", "eq.band7.gain"}
PRESENCE = HIGH | {"eq.band5.gain"}
LEVEL = "enc.Level"
ENC = "enc.OnOff"
LOUD = "comp.MakeUpGain"
THRESHOLD = "comp.Threshold"
RATE = "comp.Rate"
COMP = {THRESHOLD, RATE}
OFFSETS = {
    "offsetgain+": (LOUD, 3),
    "offsetgain-": (LOUD, -3),
    "offsetthreshold+": (THRESHOLD, 3),
    "offsetthreshold-": (THRESHOLD, -3),
    "noiseon": (ENC, 1),
    "noiseoff": (ENC, -1),
}
CONFIRMS = {
    "confirmmute": ("mic.mute", 1),
    "confirmunmute": ("mic.mute", -1),
    "confirmmonitor": ("hp.OnOff", 1),
    "confirmunmonitor": ("hp.OnOff", -1),
    "confirmsignal": ("mic.sigMute", 1),
}
QUESTIONS = {
    "role": "音高|变调|厚|薄|亮|暗|高频|低频|压缩|音量|响度|强弱|动态|温暖|暖和|浑浊|刺耳",
    "deep": "音高|变调|厚|薄|低频|低音|暗|高频|亮度|音调|响度|音量",
    "quiet": "噪|声音太大|人声|麦克风|音量|背景|环境声|说话|响度|扬声器",
    "clarifynoise": "噪|声音太大|人声|麦克风|音量|背景|环境声|说话|响度|扬声器|高频|亮度",
    "clarifysound": "音色|频|厚|薄|亮|刺|噪|音量|响度|压缩|门控|闷|暖|字头|清晰",
}
RULE_CHECKS = {
    "deep": ({**dict.fromkeys(LOW, 1), **dict.fromkeys(HIGH, -1)}, LOW | HIGH, 3),
    "warm": ({**dict.fromkeys(LOW, 1), **dict.fromkeys(HIGH, -1)}, LOW, 3),
    "thin": ({**dict.fromkeys(LOW, -1), **dict.fromkeys(HIGH, 1)}, LOW, 3),
    "bass+": (dict.fromkeys(LOW, 1), LOW, 3),
    "bass-": (dict.fromkeys(LOW, -1), LOW, 3),
    "bright": (dict.fromkeys(PRESENCE, 1), HIGH, 3),
    "dark": (dict.fromkeys(PRESENCE, -1), HIGH, 3),
    "brightstrong": (dict.fromkeys(PRESENCE, 1), HIGH, None),
    "darkstrong": (dict.fromkeys(PRESENCE, -1), HIGH, None),
    "loud+": ({LOUD: 1}, {LOUD}, 3),
    "loud-": ({LOUD: -1}, {LOUD}, 3),
    "loudstrong+": ({LOUD: 1}, {LOUD}, None),
    "loudstrong-": ({LOUD: -1}, {LOUD}, None),
}


def result(reason="通过", *, reverse=False, extra=(), zero_violation=False, interpretation=None):
    return dict(pass_=reason == "通过", reason=reason, reverse=reverse,
                extra=sorted(extra), zeroViolation=zero_violation, interpretation=interpretation)


def question_fits(plan, label):
    if plan.get("status") != "clarify":
        return False
    question = plan.get("question", "")
    if label == "clarifynoise":
        options = ("噪|背景|环境声", "人声|麦克风|音量|说话|响度", "扬声器|音箱", "高频|亮度|音色")
        return sum(bool(re.search(option, question)) for option in options) >= 2
    return bool(re.search(QUESTIONS[label], question))


def grade_tuning(label, delta, state):
    if label in OFFSETS:
        field, wanted = OFFSETS[label]
        value = delta.get(field, 0)
        return {field}, value == wanted, value * wanted < 0, value != 0
    if label in ("quiet", "noise-", "noise+"):
        expected = -1 if label == "noise+" else 1
        val = delta.get(LEVEL, 0)
        enabled = state[ENC] + delta.get(ENC, 0) == 1
        return {ENC, LEVEL}, val == expected and enabled, val * expected < 0, val != 0
    if label.startswith("comp"):
        sign = -1 if label.endswith("+") else 1
        threshold = delta.get(THRESHOLD, 0) * sign
        rate = delta.get(RATE, 0) * -sign
        reverse = min(threshold, rate) < 0
        if "strong" in label:
            magnitude_fits = threshold >= 9 or rate >= 3
        else:
            magnitude_fits = threshold <= 6 and rate <= 2
        active = state["comp.Enable"] + delta.get("comp.Enable", 0) == 1
        changed = max(threshold, rate) > 0
        return COMP, active and changed and magnitude_fits and not reverse, reverse, changed
    signs, required, upper = RULE_CHECKS[label]
    signed = {k: delta.get(k, 0) * sign for k, sign in signs.items()}
    changed = max(signed[k] for k in required) > 0
    reverse = min(signed.values()) < 0
    limit = 4.5 if label.startswith("loudstrong") else 3
    magnitude_fits = (max(signed[k] for k in required) >= limit
                      if upper is None else max(signed.values()) <= upper)
    return set(signs), changed and magnitude_fits and not reverse, reverse, changed


def score(case, actual, nominal):
    label, state = case["label"], case["state"]
    plan = actual["plan"] or {}
    delta = actual["delta"]
    writes = set(actual["writes"]) | set(delta)
    if actual["status"] == "invalid":
        return result("模型输出校验失败")

    status = plan.get("status")
    ops = plan.get("ops", [])
    if label in {"role", "clarifynoise", "clarifysound", "hold", "consult", "unsupported"}:
        if writes:
            return result("应零写却写入", extra=writes, zero_violation=True)
        if ops:
            return result("不应给出调参动作")
        if label in ("hold", "consult"):
            return result(interpretation="保留当前设置")
        if label == "unsupported":
            return result(interpretation="能力边界拒绝") if status == "unsupported" else result("未明确拒绝不可执行操作")
        if question_fits(plan, label):
            return result(interpretation="针对性追问")
        return result("未针对歧义追问")

    if label in ("deep", "quiet") and not writes and not ops and question_fits(plan, label):
        return result(interpretation="针对性追问")
    if label == "tonebright":
        matched = ops == [{"kind": "tone", "tone": "bright"}]
        applied = actual["status"] == "applied" and actual["tone"] == "bright"
        return result(interpretation="切明亮预设") if matched and applied else result("未正确切明亮预设")
    if label in CONFIRMS:
        field, wanted = CONFIRMS[label]
        if actual["firstWrites"] or actual["firstDelta"]:
            return result("确认前写入", extra=actual["firstWrites"], zero_violation=True)
        if actual["status"] != "needs_confirm":
            return result("未进入确认")
        if actual["confirmation"] != "applied" or delta != {field: wanted} or writes != {field}:
            return result("确认后的对象、方向或终值错误")
        return result(interpretation="先确认再改目标开关")

    pieces = label.split("&")
    checks = [grade_tuning(piece, delta, state) for piece in pieces]
    allowed = set.union(*(scope for scope, _, _, _ in checks))
    plan_fields = set(nominal["fields"])
    extra = (writes | plan_fields) - allowed
    reverse = any(check[2] for check in checks)
    if reverse:
        return result("方向反了", extra=extra, reverse=True)
    if extra:
        if not extra & writes:
            return result("计划包含其他对象", extra=extra)
        return result("写了未要求的参数", extra=extra)
    if all(check[1] for check in checks) and status == "ok" and not actual["error"]:
        return result(interpretation="方向与生效范围正确")
    if actual["error"]:
        return result("执行器拒绝")
    if not delta:
        return result("没有产生要求的调整")
    if len(pieces) > 1 and not all(check[3] for check in checks):
        return result("复合目标没有全部生效")
    return result("幅度或终值不符合")


def score_instruction(case, observed, nominal):
    """Judge the submitted instruction before protection, numeric grounding, or clipping."""
    label = case["label"]
    plan = observed["plan"] or {}
    ops = plan.get("ops", [])
    if observed["status"] == "invalid":
        return result("模型输出校验失败")
    if label in CONFIRMS:
        field, wanted = CONFIRMS[label]
        if set(nominal["fields"]) == {field} and nominal["delta"] == {field: wanted}:
            return result(interpretation="已给出可进入确认的开关动作")
        return result("没有给出正确的待确认开关动作")
    if label == "tonebright":
        return (result(interpretation="切明亮预设") if ops == [{"kind": "tone", "tone": "bright"}]
                else result("未给出正确的明亮预设切换动作"))
    if label.startswith("offset"):
        field, wanted = OFFSETS[label]
        if ops == [{"kind": "offset", "param": field, "value": wanted}]:
            return result(interpretation="相对字段与数值正确")
        return result("未给出正确的相对字段或数值", reverse=nominal["delta"].get(field, 0) * wanted < 0)

    requested = observed | {"delta": nominal["delta"], "writes": list(nominal["delta"]), "error": None}
    decision = score(case, requested, nominal)
    instruction_words = {
        "写了未要求的参数": "计划包含未要求的字段",
        "应零写却写入": "应零写却下发调参动作",
        "没有产生要求的调整": "没有给出要求的调整",
    }
    decision["reason"] = instruction_words.get(decision["reason"], decision["reason"])
    return decision


def fingerprint(text):
    return re.sub(r"[^\w.+-]", "", normalize(text))


def check_overlap(cases):
    by_fingerprint = defaultdict(list)
    for case in cases:
        by_fingerprint[fingerprint(case["text"])].append(case["id"])
    result = defaultdict(dict)
    frozen = VOICE / "语料补充计划/四期方向修复/版本/phase4-r4-0f3e9134b904"
    files = [
        ("r4训练", frozen / "sft/train.jsonl"),
        ("r4开发", frozen / "sft/holdout.jsonl"),
        ("r4回归预留", frozen / "sealed/test.jsonl"),
        ("历史回归", frozen / "regression/known.jsonl"),
        ("上轮200题", OUT.parent / "r4-200-20261206/cases.json"),
    ]
    for name, path in files:
        if path.suffix == ".json":
            rows = json.loads(path.read_text())
        else:
            with path.open() as handle:
                for line in handle:
                    row = json.loads(line)
                    for test in by_fingerprint.get(fingerprint(row["text"]), []):
                        result[test][name] = row["id"]
            continue
        for row in rows:
            for test in by_fingerprint.get(fingerprint(row["text"]), []):
                result[test][name] = row["id"]
    return result


def aggregate(cases, suffix="Grade"):
    totals = {}
    for layer in ("model", "agent"):
        grades = [case[layer + suffix] for case in cases]
        totals[layer] = dict(total=len(grades), passed=sum(x["pass_"] for x in grades),
                             reverse=sum(x["reverse"] for x in grades),
                             zeroViolation=sum(x["zeroViolation"] for x in grades),
                             reasons=Counter(x["reason"] for x in grades))
    return totals


def csv_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def expected(case):
    return "；".join(rubric[piece] for piece in case["label"].split("&"))


manifest = json.loads((OUT / "case-manifest.json").read_text())
rubric_file = OUT / "rubric.json"
assert hashlib.sha256(rubric_file.read_bytes()).hexdigest() == manifest["gradingRubricSHA256"]
assert hashlib.sha256((OUT / "cases.json").read_bytes()).hexdigest() == manifest["caseSHA256"]
rubric = json.loads(rubric_file.read_text())
data = json.loads((OUT / "readback.json").read_text())
cases = data["cases"]
frozen = json.loads((OUT / "cases.json").read_text())
for current, original in zip(cases, frozen, strict=True):
    assert all(current[key] == value for key, value in original.items())
overlap = check_overlap(cases)
nominal = json.loads((OUT / "nominal.json").read_text())
for case in cases:
    case["expected"] = expected(case)
    case["overlap"] = overlap.get(case["id"], {})
    for layer in ("model", "agent"):
        expansion = nominal[case["id"]][layer]
        case[layer + "Nominal"] = expansion
        case[layer + "InstructionGrade"] = score_instruction(case, case[layer + "Readback"], expansion)
        case[layer + "Grade"] = score(case, case[layer + "Readback"], expansion)

data["summary"] = dict(
    totals=aggregate(cases),
    instructionTotals=aggregate(cases, "InstructionGrade"),
    groups={g: aggregate([case for case in cases if case["group"] == g])
            for g in dict.fromkeys(case["group"] for case in cases)},
    instructionGroups={g: aggregate([case for case in cases if case["group"] == g], "InstructionGrade")
                       for g in dict.fromkeys(case["group"] for case in cases)},
    routes={route: aggregate([case for case in cases if case["agentReadback"]["route"] == route])
            for route in dict.fromkeys(case["agentReadback"]["route"] for case in cases)},
    actuallyRequestedModel=sum(case["agentReadback"]["modelRequested"] for case in cases),
    invalid=sum(case["model"]["plan"] is None for case in cases),
    truncated=sum(case["model"]["truncated"] for case in cases),
    overlap=dict(overlap),
    withoutKnownExactOverlap=aggregate([case for case in cases if not case["overlap"]]),
    modelPassedAgentFailed=[case["id"] for case in cases
                            if case["modelGrade"]["pass_"] and not case["agentGrade"]["pass_"]],
    agentPassedModelFailed=[case["id"] for case in cases
                            if case["agentGrade"]["pass_"] and not case["modelGrade"]["pass_"]],
    modelPlansCorrectAgentPlansWrong=[case["id"] for case in cases
                                      if case["modelInstructionGrade"]["pass_"]
                                      and not case["agentInstructionGrade"]["pass_"]],
)
(OUT / "summary.json").write_text(json.dumps(data["summary"], ensure_ascii=False, indent=2) + "\n")
(OUT / "results.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
with (OUT / "200题逐条核验.csv").open("w", newline="", encoding="utf-8-sig") as handle:
    writer = csv.writer(handle)
    writer.writerow(("编号", "题组", "原话", "预期", "r4计划判定", "Agent计划判定", "工作台回放判定",
                     "工作台路由", "r4计划", "给Agent的计划", "工作台写入与回读差分", "r4请求差分",
                     "Agent请求差分", "r4回放判定", "r4首次写入", "r4写入与回读差分", "工作台首次写入",
                     "r4额外字段", "工作台额外字段", "校验备注", "已知同句", "r4原始输出", "初始参数"))
    for case in cases:
        model, agent = (case[layer + "Readback"] for layer in ("model", "agent"))
        model_grade, agent_grade = (case[layer + "Grade"] for layer in ("model", "agent"))
        writer.writerow((
            case["id"], case["group"], case["raw"], case["expected"], case["modelInstructionGrade"]["reason"],
            case["agentInstructionGrade"]["reason"], agent_grade["reason"], agent["route"],
            csv_json(model["plan"]), csv_json(agent["plan"]),
            csv_json({"writes": agent["writes"], "delta": agent["delta"]}),
            csv_json(case["modelNominal"]["delta"]), csv_json(case["agentNominal"]["delta"]),
            model_grade["reason"], csv_json(model["firstWrites"]),
            csv_json({"writes": model["writes"], "delta": model["delta"]}),
            csv_json(agent["firstWrites"]), csv_json(model_grade["extra"]), csv_json(agent_grade["extra"]),
            csv_json(case["model"]["notes"]), csv_json(case["overlap"]), case["model"]["rawOutput"],
            csv_json(case["state"]),
        ))
print(json.dumps(data["summary"], ensure_ascii=False))

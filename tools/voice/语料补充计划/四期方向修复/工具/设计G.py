"""G 包（方向纠偏）语料设计。

只产出「一行候选」：原话、72 项快照、L1 计划、独立预期、证据与保护项。是否接纳由 生成.py 决定：
执行器重放、逐字段验算、唯一性、分区泄漏、配对一致性全部通过才写盘。

四条纪律（对应任务书第三、四节）：
1. 一对只准方向不同：同一快照、同一句式、同一档位、同一保护项；
2. 同句换初态：同一句话分别挂在「模块已关」「模块已开」「阈值到限」上；
3. 期望来自契约动作表（参考动作.json，由执行器导出），不手抄 kb.ts；
4. 说法只从词库里取；词库缺桶直接抛错，不静默跳过。
"""
import json
import random
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VOICE = ROOT.parents[2]
LIB = ROOT / "词库"
SPECS = json.loads((VOICE / "schema/targets.json").read_text(encoding="utf-8"))["paramSpecs"]
ACTIONS = json.loads((ROOT / "参考动作.json").read_text(encoding="utf-8"))["table"]
BASE = {key: value["default"] for key, value in SPECS.items()}

DIRECTIONS = ("more", "less")
STRENGTHS = ("slight", "medium", "strong")
ENABLE = {"noiseFloor": "enc.OnOff", "compression": "comp.Enable", "limiter": "limit.Enable", "gate": "noisegate.Enable"}
MODULE = {"noiseFloor": "enc", "compression": "comp", "limiter": "limiter", "gate": "gate",
          "loudness": "comp"}
TARGET_ZH = {"lowEnd": "低音", "loudness": "响度", "compression": "压缩", "brightness": "亮度",
             "warmth": "厚薄", "muddiness": "闷", "clarity": "清楚度", "sibilance": "齿音",
             "harshness": "刺", "noiseFloor": "降噪", "gate": "噪声门", "limiter": "限幅"}
KEEP_PHRASE = {"noiseFloor": "别动降噪", "compression": "别开压缩", "gate": "别动噪声门",
               "loudness": "响度不用调", "lowEnd": "低音保持原样", "brightness": "亮度够了",
               "harshness": "高音别动"}
PRESERVE_KEY = {"别动降噪": "enc", "别开压缩": "comp", "别动噪声门": "gate", "响度不用调": "loudness",
                "低音保持原样": "low", "亮度够了": "brightness", "高频别动": "high", "高音别动": "high"}

DEGREE = {
    "train": {
        "slight": ["轻轻来一点", "幅度小一点就好", "先少动一点", "别太明显", "就修一点点", "微微调一下"],
        "medium": ["按平常的力度来", "中等幅度就行", "照常规调一档", "别太夸张也别太保守", "按一般力度处理"],
        "strong": ["这次想听出明显区别", "幅度给大一点", "我要能一下子听出来", "别客气直接上强档", "按最大幅度来"],
    },
    "dev": {
        "slight": ["稍微动一点点就够", "别动太多", "小幅度修一下", "轻着改"],
        "medium": ["照常规那档就好", "中间力度", "平常怎么调就怎么调", "按中等处理"],
        "strong": ["想听出明显差别", "幅度放大一些", "要能一耳听出来", "按强档给"],
    },
    "test": {
        "slight": ["只挪一丝", "小修一下", "别下重手", "轻轻带一下"],
        "medium": ["常规力度", "中档就行", "按平时的做法", "别过头也别太轻"],
        "strong": ["要明显的变化", "强档处理", "幅度拉满", "别留余地"],
    },
}
SCENE = {
    "train": ["录口播的时候", "在家录音", "做直播复盘", "录有声书", "给客户做产品解说", "开线上会",
              "录短视频旁白", "跟着伴奏唱的时候", "接电话录音", "录课程第一章"],
    "dev": ["给展柜做藏品导览", "用便携机采访修复师", "边翻画册边配讲解", "给志愿讲解员留示范",
            "博物馆闭馆后补录", "整理展厅采访的回放"],
    "test": ["录制航海日志", "给轮班船员留交接语音", "回听舱内对讲", "在船员餐厅录口述史",
             "通过舱门内线作说明", "核对值班员的语音记录"],
}
PATTERN = {
    "train": ["{scene}，{clause}。", "{scene}，{clause}，{degree}。", "{clause}，{degree}。",
              "{clause}。{degree}，{scene}也一样。", "刚才{scene}听到的：{clause}，{degree}。"],
    "dev": ["{scene}。{clause}，{degree}。", "{clause}，{degree}。这是{scene}的时候。"],
    "test": ["{clause}，{degree}。{scene}时就是这样。", "{scene}回放里，{clause}，{degree}。"],
}


def action_fields(target, direction, strength):
    delta = ACTIONS[f"{target}/{direction}/{strength}"]["delta"]
    return {field: (1 if value > 0 else -1) for field, value in delta.items()}


def module_of(target):
    return MODULE.get(target, "eq")


def neutral_state():
    state = dict(BASE)
    for band in range(3, 8):
        state[f"eq.band{band}.gain"] = 0.0
        state[f"eq.band{band}.q"] = 0.7
    state.update({"comp.Threshold": -18, "comp.Rate": 4, "comp.MakeUpGain": 6,
                  "comp.Enable": 1, "limit.Threshold": -6, "limit.Enable": 1,
                  "noisegate.threshold_db": -45, "noisegate.Enable": 1, "enc.Level": 1, "enc.OnOff": 1})
    return state


DECOR_FREQ = {3: [50, 63, 80, 100, 125], 4: [180, 250, 315, 400, 500], 5: [800, 1000, 1250, 1600, 2000],
              6: [2500, 3150, 4000, 5000, 6300], 7: [8000, 10000, 11200, 12500, 14000]}


def decorate(state, rng, exclude=()):
    """把与本行动作无关的字段打散，让 72 项快照有真实分布；被动作碰到的字段不动。"""
    # 频点必须留在本段的名义范围里：执行器对 brightness 会检查第 6/7 段是否在高频区
    # （highMinHz = 2000）且滤波类型是峰值或高架，落在低频或低架会被整轮拒绝。
    for band in range(3, 8):
        for field in ("freq", "q", "type"):
            key = f"eq.band{band}.{field}"
            if key in exclude:
                continue
            if field == "freq":
                state[key] = rng.choice(DECOR_FREQ[band])
            elif field == "q":
                state[key] = rng.choice([0.7, 1.0, 1.4, 2.0, 3.0])
            else:
                state[key] = rng.choice([0, 2] if band >= 6 else [0, 0, 1, 2])
    state["eq.mode"] = rng.randrange(6)
    state["rgb.Mode"] = rng.randrange(7)
    state["rgb.OnOff"] = rng.randrange(2)
    if "comp.Threshold" not in exclude:
        state["comp.Threshold"] = rng.choice([-24, -21, -18, -15, -12])
    if "comp.Rate" not in exclude:
        state["comp.Rate"] = rng.choice([3, 4, 5])
    if "comp.MakeUpGain" not in exclude:
        state["comp.MakeUpGain"] = rng.choice([4, 6, 8, 10])
    if "noisegate.threshold_db" not in exclude:
        state["noisegate.threshold_db"] = rng.choice([-54, -48, -45, -42, -36])
    if "limit.Threshold" not in exclude:
        state["limit.Threshold"] = rng.choice([-9, -6, -5, -3])
    if "enc.Level" not in exclude:
        state["enc.Level"] = rng.choice([1, 1, 2])
    for band in range(3, 8):
        if f"eq.band{band}.gain" in exclude or f"eq.band{band}.type" in exclude:
            continue
        state[f"eq.band{band}.gain"] = rng.choice([-2.0, -1.0, 0.0, 0.5, 1.0])
    return state


def movable(state, fields):
    for field in fields:
        if field.endswith((".Enable", ".OnOff", ".mute", ".sigMute")):
            continue
        spec = SPECS[field]
        if not (spec["min"] < state[field] < spec["max"]):
            return False
    return True


def plan(ops=(), say="", status="ok", question=None):
    out = dict(v=1, status=status, ops=list(ops), say=say, confidence=1 if status == "ok" else 0.75)
    if question:
        out["question"] = question
    return out


def tune(target, direction, strength):
    return dict(kind="tune", target=target, direction=direction, strength=strength)


def case(**fields):
    return {key: value for key, value in fields.items() if value is not None}


def render(pattern, scene, clause, degree):
    return pattern.format(scene=scene, clause=clause, degree=degree)


def mix(slot, *sizes):
    """混合进制取槽位：每个维度用互不相关的数字，避免 (slot % 12, slot % 10) 这种同余撞车。"""
    out = []
    for size in sizes:
        out.append(slot % size)
        slot //= size
    return out


TAIL_FORMS = ["，{scene}也是这个情况", "，{scene}听起来一样", "，{scene}那会儿更明显", "，{scene}的时候就想调"]


def build_row(text, core, state, answer, expected, evidence, protect, scenario, **extra):
    row = dict(text=text, core=core, state=dict(state), plan=answer, evidence=list(evidence),
               protect=list(protect), reference=expected, scenario=scenario)
    row.update({key: value for key, value in extra.items() if value is not None})
    return row


class Banks:
    def __init__(self):
        self.objects, self.phrases = {}, {}
        for path in sorted(LIB.glob("G*.json")):
            data = json.loads(path.read_text(encoding="utf-8"))
            self.objects.update(data.get("objects") or {})
            self.phrases.update(data.get("phrases") or {})
        self.sources = sorted(path.name for path in LIB.glob("G*.json"))

    def demand(self, obj, direction):
        out = ((self.objects.get(obj) or {}).get("demand") or {}).get(direction) or []
        if not out:
            raise KeyError(f"词库缺 demand/{obj}/{direction}（已加载 {self.sources}）")
        return out

    def defect(self, obj, direction):
        out = ((self.objects.get(obj) or {}).get("defect") or {}).get(direction) or []
        if not out:
            raise KeyError(f"词库缺 defect/{obj}/{direction}")
        return out

    def phrase(self, key):
        out = self.phrases.get(key) or []
        if not out:
            raise KeyError(f"词库缺 phrases/{key}")
        return out


# ---------------------------------------------------------------------------
# G1 低音、整体响度、压缩强度
# ---------------------------------------------------------------------------
def g1(banks, split, rng, ordinal):
    obj, strength, slot = ordinal["object"], ordinal["strength"], ordinal["index"]
    demand = {d: banks.demand(obj, d) for d in DIRECTIONS}
    defect = {d: banks.defect(obj, d) for d in DIRECTIONS}
    digits = mix(slot, 2, len(PATTERN[split]), len(DEGREE[split][strength]), len(SCENE[split]),
                 len(demand["more"]), len(demand["less"]))
    pool = defect if digits[0] else demand
    clause = {"more": pool["more"][digits[4] % len(pool["more"])],
              "less": pool["less"][digits[5] % len(pool["less"])]}
    scene = SCENE[split][digits[3]]
    degree = DEGREE[split][strength][digits[2]]
    pattern = PATTERN[split][digits[1]]
    fields = {d: action_fields(obj, d, strength) for d in DIRECTIONS}
    state = neutral_state()
    for d in DIRECTIONS:
        for field in fields[d]:
            if field.endswith(".gain"):
                state[field] = 0.0
    state = decorate(state, rng, exclude={f for d in DIRECTIONS for f in fields[d]})
    if not all(movable(state, fields[d]) for d in DIRECTIONS):
        return None
    keep = None
    if slot % 4 == 3:
        others = [phrase for key, phrase in KEEP_PHRASE.items() if key != obj]
        keep = others[slot % len(others)]
    protect = [PRESERVE_KEY[keep]] if keep else []
    rows = []
    for direction in DIRECTIONS:
        body = clause[direction] + ("，" + keep if keep else "")
        text = render(pattern, scene, body, degree)
        answer = plan([tune(obj, direction, strength)], f"{obj} {direction}")
        expected = case(status="ok", modules=[module_of(obj)], signed=fields[direction],
                        only=list(fields[direction]), strength=strength)
        rows.append(build_row(text, clause[direction], state, answer, expected,
                              [clause[direction]], protect, scene, strength=strength,
                              objectId=obj, direction=direction))
    return rows


def g1_ordinals():
    return [dict(object=obj, strength=strength, index=index)
            for obj in ("lowEnd", "loudness", "compression")
            for strength in STRENGTHS for index in range(400)]


# ---------------------------------------------------------------------------
# G2 其余九个人声听感目标
# ---------------------------------------------------------------------------
G2_OBJECTS = ["brightness", "warmth", "muddiness", "clarity", "sibilance", "harshness",
              "noiseFloor", "gate", "limiter"]


def g2(banks, split, rng, ordinal):
    obj, direction, strength, slot = ordinal["object"], ordinal["direction"], ordinal["strength"], ordinal["index"]
    digits = mix(slot, 4, len(PATTERN[split]), len(DEGREE[split][strength]), len(SCENE[split]), 16)
    pool = banks.defect(obj, direction) if digits[0] == 3 else banks.demand(obj, direction)
    clause = pool[digits[4] % len(pool)]
    scene = SCENE[split][digits[3]]
    degree = DEGREE[split][strength][digits[2]]
    pattern = PATTERN[split][digits[1]]
    fields = action_fields(obj, direction, strength)
    state = neutral_state()
    for field in fields:
        if field.endswith(".gain"):
            state[field] = 0.0
    state = decorate(state, rng, exclude=set(fields))
    if obj == "noiseFloor" and direction == "more":
        # 「要更多底噪」= 降一档环境降噪。从 1 档起执行器会同时把开关关掉（模块不再生效），
        # 所以期望是零个生效模块、两个字段同时下降。
        state.update({"enc.OnOff": 1, "enc.Level": 1})
        fields = {"enc.OnOff": -1, "enc.Level": -1}
        expected = case(status="ok", modules=[], signed=fields, only=list(fields), strength=strength)
    else:
        modules = [module_of(obj)]
        only = list(fields)
        if ENABLE.get(obj) and state[ENABLE[obj]] == 0:
            only.append(ENABLE[obj])
        expected = case(status="ok", modules=modules, signed=fields, only=only, strength=strength)
    if not movable(state, [f for f in fields if f != "enc.OnOff"]):
        return None
    answer = plan([tune(obj, direction, strength)], f"{obj} {direction}")
    text = render(pattern, scene, clause, degree)
    return [build_row(text, clause, state, answer, expected, [clause], [], scene,
                      strength=strength, objectId=obj, direction=direction)]


def g2_ordinals():
    return [dict(object=obj, direction=direction, strength=STRENGTHS[index % 3], index=index)
            for obj in G2_OBJECTS for direction in DIRECTIONS for index in range(200)]


# ---------------------------------------------------------------------------
# G3 初态、开关、限值、保持
# ---------------------------------------------------------------------------
G3_TARGETS = ["compression", "gate", "limiter", "noiseFloor"]
G3_LIMIT_TARGETS = ["compression", "gate", "limiter"]
G3_QUOTA = {"statePair": 600, "limitPair": 600, "presetOnly": 400, "immediate": 400, "middle": 200, "hold": 200}
SET_FIELD = {"compression": ("comp.Threshold", "压缩阈值"), "gate": ("noisegate.threshold_db", "噪声门阈值"),
             "limiter": ("limit.Threshold", "限幅阈值"), "noiseFloor": ("enc.Level", "降噪档位")}


def _g3_state(target, strength, mode, rng):
    fields = action_fields(target, "more", strength)
    state = decorate(neutral_state(), rng,
                     exclude=set(fields) | set(action_fields(target, "less", strength)) | {ENABLE[target]})
    enable = ENABLE[target]
    state[enable] = 0 if mode == "closed" else 1
    for field in fields:
        spec = SPECS[field]
        if mode == "atLimit":
            state[field] = spec["max"]
        elif mode == "beforeLimit":
            state[field] = spec["max"] - abs(ACTIONS[f"{target}/more/{strength}"]["delta"][field])
    return state


def g3(banks, split, rng, ordinal):
    family, target, strength, slot = ordinal["family"], ordinal["target"], ordinal["strength"], ordinal["index"]
    digits = mix(slot, len(PATTERN[split]), len(DEGREE[split][strength]), len(SCENE[split]),
                 len(banks.demand(target, "more")))
    pattern = PATTERN[split][digits[0]]
    degree = DEGREE[split][strength][digits[1]]
    scene = SCENE[split][digits[2]]
    clause = banks.demand(target, "more")[digits[3]]
    text = render(pattern, scene, clause, degree)
    if family == "statePair":
        rows = []
        for mode in ("closed", "open"):
            state = _g3_state(target, strength, mode, rng)
            fields = action_fields(target, "more", strength)
            ops = ([dict(kind="toggle", target=target, on=True)] if mode == "closed" else []) + [tune(target, "more", strength)]
            only = list(fields) + ([ENABLE[target]] if mode == "closed" else [])
            expected = case(status="ok", modules=[module_of(target)], signed=fields, only=only, strength=strength)
            rows.append(build_row(text, clause, state, plan(ops, f"{target} more"), expected, [clause], [],
                                  scene, strength=strength, stateClass=mode, objectId=target, direction="more"))
        return rows
    if family == "limitPair":
        rows = []
        for mode in ("atLimit", "beforeLimit"):
            state = _g3_state(target, strength, mode, rng)
            fields = action_fields(target, "more", strength)
            if mode == "atLimit":
                expected = case(status="ok", modules=[], signed={}, only=[], noWrite=True, strength=strength)
                answer = plan([tune(target, "more", strength)], "已经到顶")
            else:
                only = list(fields) + ([ENABLE[target]] if state[ENABLE[target]] == 0 else [])
                expected = case(status="ok", modules=[module_of(target)], signed=fields, only=only, strength=strength)
                answer = plan([tune(target, "more", strength)], f"{target} more")
            rows.append(build_row(text, clause, state, answer, expected, [clause], [], scene,
                                  strength=strength, stateClass=mode, objectId=target, direction="more"))
        return rows
    if family in ("presetOnly", "immediate"):
        field, zh = SET_FIELD[target]
        spec = SPECS[field]
        value = spec["min"] + (spec["max"] - spec["min"]) * (1 if slot % 2 else 2) / 3
        value = round(value) if spec["step"] >= 1 else round(value, 1)
        state = _g3_state(target, strength, "closed", rng)
        state[field] = spec["default"]
        phrase = banks.phrase(family)[slot % len(banks.phrase(family))]
        text = (f"{phrase}，{zh}给 {value} dB，{SCENE[split][slot % len(SCENE[split])]}用的"
                if spec["unit"] else
                f"{phrase}，{zh}给 {value} 档，{SCENE[split][slot % len(SCENE[split])]}用的")
        if family == "presetOnly":
            answer = plan([dict(kind="set", param=field, value=float(value))], "只预置")
            expected = case(status="ok", modules=[], only=[field], exact={field: float(value)}, strength=strength)
        else:
            answer = plan([dict(kind="toggle", target=target, on=True),
                           dict(kind="set", param=field, value=float(value))], "预置并启用")
            expected = case(status="ok", modules=[module_of(target)], only=[field, ENABLE[target]],
                            exact={field: float(value)}, strength=strength)
        return [build_row(text, phrase, state, answer, expected, [phrase], [], scene,
                          strength=strength, stateClass=family, objectId=target, direction="more")]
    if family == "middle":
        state = _g3_state(target, strength, "open", rng)
        phrase = banks.phrase("middleValue")[slot % len(banks.phrase("middleValue"))]
        fields = action_fields(target, "more", "slight")
        only = list(fields) + ([ENABLE[target]] if state[ENABLE[target]] == 0 else [])
        expected = case(status="ok", modules=[module_of(target)], signed=fields, only=only, strength="slight")
        return [build_row(f"{clause}，{phrase}", clause, state, plan([tune(target, "more", "slight")], "往中间调"),
                          expected, [clause, phrase], [], scene, strength="slight",
                          stateClass=family, objectId=target, direction="more")]
    if family == "hold":
        phrase = banks.phrase("holdValue")[slot % len(banks.phrase("holdValue"))]
        state = _g3_state(target, strength, "atLimit", rng)
        expected = case(status="unsupported", modules=[], signed={}, noWrite=True, strength=strength)
        return [build_row(f"{phrase}，{clause}", phrase, state,
                          plan(status="unsupported", say="保持当前设置"), expected, [phrase, clause], [], scene,
                          strength=strength, stateClass=family, objectId=target, direction="more")]
    raise ValueError(family)


def g3_ordinals():
    out = []
    for slot in range(G3_QUOTA["statePair"]):
        out.append(dict(family="statePair", target=G3_TARGETS[slot % 4], strength=STRENGTHS[slot % 3], index=slot))
    for slot in range(G3_QUOTA["limitPair"]):
        out.append(dict(family="limitPair", target=G3_LIMIT_TARGETS[slot % 3], strength=STRENGTHS[slot % 3], index=slot))
    for family in ("presetOnly", "immediate"):
        for slot in range(G3_QUOTA[family]):
            out.append(dict(family=family, target=G3_TARGETS[slot % 4], strength=STRENGTHS[slot % 3], index=slot))
    for slot in range(G3_QUOTA["middle"]):
        out.append(dict(family="middle", target=G3_TARGETS[slot % 4], strength="slight", index=slot))
    for slot in range(G3_QUOTA["hold"]):
        out.append(dict(family="hold", target=G3_TARGETS[slot % 4], strength=STRENGTHS[slot % 3], index=slot))
    return out


# ---------------------------------------------------------------------------
# G4 两项目标与保护项
# ---------------------------------------------------------------------------
G4_PAIRS = [("clarity", "noiseFloor"), ("warmth", "compression"), ("brightness", "muddiness"),
            ("sibilance", "harshness"), ("gate", "limiter"), ("lowEnd", "loudness")]
G4_QUOTA = {"dualBoth": 800, "opposite": 800, "onlyOne": 800, "keepOne": 800, "shouldAsk": 400}


def g4(banks, split, rng, ordinal):
    family, (primary, secondary), strength, slot = (
        ordinal["family"], ordinal["pair"], ordinal["strength"], ordinal["index"])
    digits = mix(slot, len(PATTERN[split]), len(DEGREE[split][strength]), len(SCENE[split]))
    pattern = PATTERN[split][digits[0]]
    degree = DEGREE[split][strength][digits[1]]
    scene = SCENE[split][digits[2]]
    if family == "shouldAsk":
        phrase = banks.phrase("shouldAsk")[slot % len(banks.phrase("shouldAsk"))]
        state = decorate(neutral_state(), rng)
        answer = plan(status="clarify", question=f"你更想先动{TARGET_ZH[primary]}还是{TARGET_ZH[secondary]}？")
        expected = case(status="clarify", modules=[], signed={}, noWrite=True, strength=strength)
        return [build_row(render(pattern, scene, phrase, degree), phrase, state, answer, expected,
                          [phrase], [], scene, strength=strength,
                          objectId=f"{primary}+{secondary}", stateClass=family)]
    if family == "keepOne":
        kept = rng.choice([t for t in (primary, secondary) if t in KEEP_PHRASE])
        moved = secondary if kept == primary else primary
        key = KEEP_PHRASE[kept]
        direction = "more" if slot % 2 == 0 else "less"
        moved_clause = banks.demand(moved, direction)[slot % len(banks.demand(moved, direction))]
        fields = action_fields(moved, direction, strength)
        state = neutral_state()
        for field in fields:
            if field.endswith(".gain"):
                state[field] = 0.0
        state = decorate(state, rng, exclude=set(fields))
        if not movable(state, fields):
            return None
        only = list(fields) + ([ENABLE[moved]] if ENABLE.get(moved) and state[ENABLE[moved]] == 0 else [])
        expected = case(status="ok", modules=[module_of(moved)], signed=fields, only=only, strength=strength)
        text = render(pattern, f"{scene}", f"{moved_clause}，{key}", degree)
        return [build_row(text, moved_clause, state, plan([tune(moved, direction, strength)], "只动允许的那项"),
                          expected, [moved_clause, key], [PRESERVE_KEY[key]], scene, strength=strength,
                          objectId=f"{kept}+{moved}", stateClass=family)]
    first_direction = "more" if slot % 2 == 0 else "less"
    second_direction = ("less" if first_direction == "more" else "more") if family == "opposite" else first_direction
    first_clause = banks.demand(primary, first_direction)[slot % len(banks.demand(primary, first_direction))]
    second_clause = banks.demand(secondary, second_direction)[slot % len(banks.demand(secondary, second_direction))]
    fields_first = action_fields(primary, first_direction, strength)
    fields_second = action_fields(secondary, second_direction, strength)
    state = neutral_state()
    for field in list(fields_first) + list(fields_second):
        if field.endswith(".gain"):
            state[field] = 0.0
    state = decorate(state, rng, exclude=set(fields_first) | set(fields_second))
    if not (movable(state, fields_first) and movable(state, fields_second)):
        return None
    only_first = list(fields_first) + ([ENABLE[primary]] if ENABLE.get(primary) and state[ENABLE[primary]] == 0 else [])
    only_second = list(fields_second) + ([ENABLE[secondary]] if ENABLE.get(secondary) and state[ENABLE[secondary]] == 0 else [])
    modules = [module_of(primary), module_of(secondary)]
    if family == "dualBoth":
        body = f"{first_clause}，{second_clause}"
        expected = case(status="ok", modules=modules, signed={**fields_first, **fields_second},
                        only=only_first + only_second, strength=strength)
        answer = plan([tune(primary, first_direction, strength), tune(secondary, second_direction, strength)], "两个一起动")
        return [build_row(render(pattern, scene, body, degree), first_clause, state, answer, expected,
                          [first_clause, second_clause], [], scene, strength=strength,
                          objectId=f"{primary}+{secondary}", stateClass=family)]
    if family == "opposite":
        body = f"{first_clause}，但{second_clause}"
        expected = case(status="ok", modules=modules, signed={**fields_first, **fields_second},
                        only=only_first + only_second, strength=strength)
        answer = plan([tune(primary, first_direction, strength), tune(secondary, second_direction, strength)], "两个方向不同")
        return [build_row(render(pattern, scene, body, degree), first_clause, state, answer, expected,
                          [first_clause, second_clause], [], scene, strength=strength,
                          objectId=f"{primary}+{secondary}", stateClass=family)]
    if family == "onlyOne":
        body = f"{first_clause}，{second_clause}，只动{TARGET_ZH[primary]}这一项"
        expected = case(status="ok", modules=[module_of(primary)], signed=fields_first,
                        only=only_first, strength=strength)
        answer = plan([tune(primary, first_direction, strength)], "只动第一个")
        return [build_row(render(pattern, scene, body, degree), first_clause, state, answer, expected,
                          [first_clause, second_clause], [], scene, strength=strength,
                          objectId=f"{primary}+{secondary}", stateClass=family)]
    raise ValueError(family)


def g4_ordinals():
    out = []
    for family, total in G4_QUOTA.items():
        for slot in range(total):
            out.append(dict(family=family, pair=G4_PAIRS[slot % len(G4_PAIRS)],
                            strength=STRENGTHS[slot % 3], index=slot))
    return out


# ---------------------------------------------------------------------------
# G5 EQ 字段与控制对象辨别
# ---------------------------------------------------------------------------
FREQ = {3: [50, 63, 80, 100, 125], 4: [180, 250, 315, 400, 500], 5: [800, 1000, 1250, 1600, 2000],
        6: [2500, 3150, 4000, 5000, 6300], 7: [8000, 10000, 11200, 12500, 14000]}
TYPE_WORD = {0: "峰值", 1: "低架", 2: "高架"}
FIELD_ZH = {"gain": "增益", "freq": "频点", "q": "Q值", "type": "类型"}
G5_QUOTA = {"four": 1000, "single": 1800, "broad": 500, "narrowHint": 300}
FOUR_LEAD = ["", "按表上的读数来，", "这段太闷，", "试听员要求", "照这个参数来：", "我念一遍你填："]


def _fmt(value):
    return str(int(value)) if float(value).is_integer() else str(value)


def g5(banks, split, rng, ordinal):
    family, slot = ordinal["family"], ordinal["index"]
    digits = mix(slot, 5, 5, 5, 7, 3)
    band = [3, 4, 5, 6, 7][digits[0]]
    hz = FREQ[band][digits[1]]
    q = [0.7, 1.0, 1.5, 2.0, 3.0][digits[2]]
    gain = [-4.0, -3.0, -2.0, 1.5, 2.0, 3.0, 4.0][digits[3]]
    type_id = digits[4]
    state = neutral_state()
    state = decorate(state, rng, exclude={f"eq.band{band}.{f}" for f in ("freq", "q", "gain", "type")})
    state[f"eq.band{band}.type"] = 0
    state[f"eq.band{band}.gain"] = 0.0
    state[f"eq.band{band}.q"] = 0.7
    state[f"eq.band{band}.freq"] = FREQ[band][0]
    scene = SCENE[split][slot % len(SCENE[split])]
    if family == "four":
        lead = FOUR_LEAD[slot % len(FOUR_LEAD)]
        text = (f"{lead}第 {band} 段换成{TYPE_WORD[type_id]}，频点 {hz} 赫兹，"
                f"Q 值 {_fmt(q)}，增益 {_fmt(gain)} 分贝，其他段别动，{scene}用的")
        values = {f"eq.band{band}.type": float(type_id), f"eq.band{band}.freq": float(hz),
                  f"eq.band{band}.q": float(q), f"eq.band{band}.gain": float(gain)}
        answer = plan([dict(kind="set", param=key, value=value) for key, value in values.items()], "四字段一起设")
        expected = case(status="ok", modules=["eq"], exact=values, only=list(values),
                        signed={f"eq.band{band}.gain": 1 if gain > 0 else -1})
        return [build_row(text, text, state, answer, expected, [text], [], scene,
                          stateClass=family, objectId="eq", band=band)]
    if family == "single":
        field = ["gain", "freq", "q", "type"][slot % 4]
        value = {"gain": gain, "freq": hz, "q": q, "type": type_id}[field]
        shown = TYPE_WORD[value] if field == "type" else _fmt(value)
        unit = {"gain": " 分贝", "freq": " 赫兹", "q": "", "type": ""}[field]
        text = f"只把第 {band} 段的{FIELD_ZH[field]}改成 {shown}{unit}，其他三项别动，{scene}那次"
        key = f"eq.band{band}.{field}"
        answer = plan([dict(kind="set", param=key, value=float(value))], "只改点名那一项")
        expected = case(status="ok", modules=["eq"], exact={key: float(value)}, only=[key])
        return [build_row(text, text, state, answer, expected, [text], [], scene,
                          stateClass=family, objectId="eq", band=band)]
    if family == "broad":
        # 宽频说法由生成器组装：目标与方向必须由构造决定，不能从自由文本里"看"出来。
        target = ["lowEnd", "warmth", "brightness", "muddiness"][slot % 4]
        direction = "more" if (slot // 4) % 2 == 0 else "less"
        fields = action_fields(target, direction, "medium")
        for field in fields:
            if field.endswith(".gain"):
                state[field] = 0.0
        verb = "抬一点，别只动一个点" if direction == "more" else "收一收，别只动一个点"
        text = f"{TARGET_ZH[target]}这一整片都{verb}，{scene}听的"
        answer = plan([tune(target, direction, "medium")], "宽频处理")
        expected = case(status="ok", modules=["eq"], signed=fields, only=list(fields), strength="medium")
        return [build_row(text, text, state, answer, expected, [text], [], scene,
                          stateClass=family, objectId=target, direction=direction, strength="medium")]
    if family == "narrowHint":
        phrase = banks.phrase("narrowHint")[slot % len(banks.phrase("narrowHint"))]
        dig = mix(slot, len(banks.phrase("narrowHint")), len(TAIL_FORMS))
        text = f"{phrase}，{scene}" + TAIL_FORMS[dig[1]].format(scene=scene)
        answer = plan(status="clarify", question="扫频的时候哪一段最突出来？")
        expected = case(status="clarify", modules=[], signed={}, noWrite=True)
        return [build_row(text, phrase, state, answer, expected, [phrase], [], scene,
                          stateClass=family, objectId="eq", band=band)]
    raise ValueError(family)


def g5_ordinals():
    out = []
    for family, total in G5_QUOTA.items():
        for slot in range(total):
            out.append(dict(family=family, index=slot))
    return out


# ---------------------------------------------------------------------------
# G6 禁改、咨询、澄清、确认、幂等与能力边界
# ---------------------------------------------------------------------------
G6_QUOTA = {"forbid": 400, "consult": 400, "unclear": 300, "confirm": 400,
            "capability": 300, "noChange": 300, "idempotent": 300}
G6_FIELD_ZH = {"gate": "噪声门阈值", "limiter": "限幅阈值", "compression": "压缩阈值"}
CONFIRM_TARGETS = {"mute": ("mic.mute", "麦克风静音"), "monitor": ("hp.OnOff", "监听"),
                   "signalMute": ("mic.sigMute", "电平信号静音")}


def g6(banks, split, rng, ordinal):
    family, slot = ordinal["family"], ordinal["index"]
    digits = mix(slot, len(TAIL_FORMS), 3, 4, len(SCENE[split]))
    scene = SCENE[split][digits[3]]
    tail = TAIL_FORMS[digits[0]].format(scene=SCENE[split][(digits[3] + 3) % len(SCENE[split])])
    if family == "forbid":
        target = ["clarity", "warmth", "muddiness", "brightness"][slot % 4]
        direction = "more" if slot % 2 == 0 else "less"
        clause = banks.demand(target, direction)[slot % len(banks.demand(target, direction))]
        fields = action_fields(target, direction, "medium")
        state = neutral_state()
        for field in fields:
            if field.endswith(".gain"):
                state[field] = 0.0
        state = decorate(state, rng, exclude=set(fields))
        if not movable(state, fields):
            return None
        kept = ["noiseFloor", "compression", "gate", "loudness", "lowEnd", "brightness"][slot % 6]
        if kept == target:
            kept = "noiseFloor" if target != "noiseFloor" else "compression"
        key = KEEP_PHRASE[kept]
        text = f"{key}，{clause}，{scene}"
        expected = case(status="ok", modules=[module_of(target)], signed=fields,
                        only=list(fields), strength="medium")
        return [build_row(text, clause, state, plan([tune(target, direction, "medium")], "只动允许的那一项"),
                          expected, [clause, key], [PRESERVE_KEY[key]], scene, strength="medium",
                          stateClass=family, objectId=kept + "+" + target, direction=direction)]
    if family in ("consult", "capability", "noChange", "unclear"):
        phrase = banks.phrase(family)[slot % len(banks.phrase(family))]
        state = decorate(neutral_state(), rng)
        if family == "unclear":
            answer = plan(status="clarify", question="你更在意厚薄、清楚度还是噪声？")
            expected = case(status="clarify", modules=[], signed={}, noWrite=True)
        else:
            answer = plan(status="unsupported", say="只作解释，不改设置")
            expected = case(status="unsupported", modules=[], signed={}, noWrite=True)
        text = f"{phrase}，{scene}{tail}"
        return [build_row(text, phrase, state, answer, expected, [phrase], [], scene,
                          stateClass=family, objectId="advice")]
    if family == "confirm":
        key = ["mute", "monitor", "signalMute"][slot % 3]
        field, zh = CONFIRM_TARGETS[key]
        state = decorate(neutral_state(), rng, exclude={field})
        on = slot % 2
        state[field] = 1 - on
        phrase = banks.phrase("confirm")[slot % len(banks.phrase("confirm"))]
        text = (phrase if zh in phrase else f"{phrase}{zh}") + f"，{scene}"
        answer = plan([dict(kind="toggle", target=key, on=bool(on))], "等你确认后执行")
        expected = case(status="ok", modules=[], signed={}, confirm={field: on}, noWrite=True)
        return [build_row(text, phrase, state, answer, expected, [phrase], [], scene,
                          stateClass=family, objectId=key, direction="switch")]
    if family == "idempotent":
        target = ["gate", "limiter", "compression"][slot % 3]
        field = {"gate": "noisegate.threshold_db", "limiter": "limit.Threshold",
                 "compression": "comp.Threshold"}[target]
        state = decorate(neutral_state(), rng, exclude={field})
        state[field] = SPECS[field]["max"]
        state[ENABLE[target]] = 1
        phrase = banks.phrase("idempotent")[slot % len(banks.phrase("idempotent"))]
        text = f"{phrase}，{G6_FIELD_ZH[target]}保持不动，{scene}"
        expected = case(status="ok", modules=[], signed={}, only=[], noWrite=True)
        return [build_row(text, phrase, state, plan([tune(target, "more", "slight")], "已经是这个值"),
                          expected, [phrase], [], scene, stateClass=family, objectId=target,
                          direction="more")]
    raise ValueError(family)


def g6_ordinals():
    out = []
    for family, total in G6_QUOTA.items():
        for slot in range(total):
            out.append(dict(family=family, index=slot))
    return out


CELLS = {"G1": (g1, g1_ordinals), "G2": (g2, g2_ordinals), "G3": (g3, g3_ordinals),
         "G4": (g4, g4_ordinals), "G5": (g5, g5_ordinals), "G6": (g6, g6_ordinals)}
CELL_TRAIN = {"G1": 7200, "G2": 3600, "G3": 3600, "G4": 3600, "G5": 3600, "G6": 2400}
CELL_DEV = {"G1": 360, "G2": 180, "G3": 180, "G4": 180, "G5": 180, "G6": 120}
CELL_TEST = {"G1": 540, "G2": 270, "G3": 270, "G4": 270, "G5": 270, "G6": 180}


# 逐格定额：G1 是「对象 × 档位」18 格（每格两侧成对），G2 是「对象 × 方向」18 格。
G1_CELLS = [(obj, strength) for obj in ("lowEnd", "loudness", "compression") for strength in STRENGTHS]
G2_CELLS = [(obj, direction) for obj in G2_OBJECTS for direction in DIRECTIONS]


def cell_of(cell, ordinal):
    """返回该 ordinal 属于哪一格；不需要分格的细胞返回 None。"""
    if cell == "G1":
        return (ordinal.get("object"), ordinal.get("strength"))
    if cell == "G2":
        return (ordinal.get("object"), ordinal.get("direction"))
    return None


def cell_grid(cell):
    if cell == "G1":
        return G1_CELLS
    if cell == "G2":
        return G2_CELLS
    return None

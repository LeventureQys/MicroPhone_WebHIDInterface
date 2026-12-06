"""独立标尺先产生对象、方向、字段和授权，再组装 L1。"""
from 设计G import ACTIONS, ENABLE, SPECS, decorate, module_of, neutral_state, plan, tune

DIRECTIONS = ("more", "less")
STRENGTHS = ("slight", "medium", "strong")
OBJECTS = {
    "lowEnd": ("低音量感", "低音的分量", "低频底子", "人声下盘", "低频厚度", "低音那一层", "低音",
               "声音下沿的低频", "低频托底", "整个低端的存在感", "底部的低音能量", "低频的重量"),
    "loudness": ("整体响度", "总音量", "输出整体电平", "总体声音大小", "整体输出音量", "录出来的整体响度",
                 "声音从头到尾的音量", "整段人声输出", "人声的总体电平", "全段音量", "总体声量", "全局响度"),
    "compression": ("压缩强度", "动态压缩的力度", "压缩器的处理量", "压平强弱的力度", "人声压缩",
                    "压缩的程度", "动态收束的程度", "压缩效果", "收拢强弱差的力度", "压缩器的控制力度",
                    "压缩前后动态变化的处理量", "压缩器压住起伏的力度"),
}
G1_STEPS = {
    "lowEnd": {"eq.band3.gain": (2, 4, 6)},
    "loudness": {"comp.MakeUpGain": (1.5, 3, 6)},
    "compression": {"comp.Threshold": (-3, -6, -10), "comp.Rate": (1, 2, 3)},
}

# 一个槽位代表一整对。句内只替换方向槽，不把背景、称呼或程度词算作核心多样性。
G1_FORMS = {
    "train": (
        ("把{obj}{verb}", "推高/拉低"), ("{obj}{verb}些", "加强/减弱"),
        ("给我{verb}{obj}", "增加/减少"), ("{obj}需要往{verb}走", "上/下"),
        ("帮我把{obj}{verb}", "调高/调低"), ("试听里{obj}想{verb}", "提升/降低"),
        ("可以{verb}一下{obj}吗", "抬升/压低"), ("我需要更{verb}的{obj}", "大/小"),
        ("{obj}给我{verb}些", "往上拨/往下拨"), ("请{verb}{obj}这一项", "加重/减轻"),
        ("把{obj}调得比当前{verb}", "高/低"), ("比上一遍{verb}些{obj}", "多留/少留"),
        ("现在这个{obj}还得{verb}", "抬一抬/降一降"), ("只{verb}{obj}的量", "往上调/往下调"),
        ("我想把{obj}向{verb}修", "增强的方向/减弱的方向"), ("{obj}再{verb}就对了", "加上去/削下来"),
        ("帮我在现有的{obj}上{verb}", "加码/减量"), ("从当前值把{obj}{verb}", "上调/下调"),
        ("{obj}要{verb}才合适", "比现在重/比现在轻"), ("先把{obj}{verb}一下", "拱上去/收回来"),
        ("让{obj}有更{verb}的量", "多/少"), ("按现在这个{obj}再{verb}", "往上挪/往下挪"),
        ("光把{obj}的程度{verb}", "增大/缩小"), ("我想听到{obj}{verb}后的结果", "升高/下降"),
        ("这段试听的{obj}{verb}，帮我修一下", "偏少，该补/偏多，该削"),
        ("回放中的{obj}{verb}，我想你修一下", "太弱了得补/太强了得收"),
        ("我觉得{obj}{verb}，改完再听一遍", "给得不够，往上推/给得过头，往下拉"),
        ("录好才发现{obj}{verb}，从现在的设置接着改", "不足需要加量/过量需要减量"),
    ),
    "dev": (
        ("以当前为基准，{obj}要比这遍{verb}", "更强/更弱"),
        ("返听时把{obj}处理得更{verb}", "强/弱"),
        ("{obj}在现有基础上再{verb}", "添一层/去一层"),
        ("能把{obj}{verb}吗", "调到更多/调到更少"),
        ("排一次试听，我要听{obj}{verb}后的版本", "增量/减量"),
    ),
    "test": (
        ("我希望下一遍的{obj}比这一遍{verb}", "更有分量/更少分量"),
        ("把{obj}往需要的那边挪，具体是{verb}", "让它增长/让它缩减"),
        ("这遍的{obj}调到{verb}的方向再听", "比原来多/比原来少"),
        ("{obj}我要往{verb}的那头调", "加深/变浅"),
        ("参数别回原点，{verb}现在的{obj}", "上提/下拉"),
        ("拿当前{obj}做起点，我要再{verb}", "垫高/压下"),
    ),
}
DEGREE = {
    "train": ("小幅就行，轻档", "按中档，常规幅度", "强档，要听得很明显"),
    "dev": ("仅做轻度调整", "幅度按中间档走", "用大幅度的强档"),
    "test": ("微调，幅度要小", "力度适中，按中档", "用大动作，力度选强"),
}
CONTEXT = {
    "train": ("录口播", "朗读文本", "录访谈开场", "做旁白", "连麦讲话", "录课程",
              "讲评测内容", "留试听", "演示麦克风", "录广告词", "录配音", "做会议试音"),
    "dev": ("展签试录", "展厅解说", "整理馆内访谈", "修复师录音", "藏品朗读", "交付听审"),
    "test": ("交接播报", "港口口述", "航海日志", "舱内对讲", "海图说明", "船员访问"),
}
PRESERVE = {
    "lowEnd": ("enc", "降噪保持原样"),
    "loudness": ("low", "低音保持原样"),
    "compression": ("loud", "整体响度不用调"),
}


def state_for(rng):
    state = decorate(neutral_state(), rng)
    state.update({"eq.band3.type": 1, "eq.band3.q": 0.7, "eq.band3.freq": rng.choice((80, 100, 125)),
                  "eq.band3.gain": rng.choice((-3.5, -2, -1, 0, 1, 2, 3)),
                  "comp.MakeUpGain": rng.choice((7, 8, 10, 12, 15, 18)),
                  "comp.Rate": rng.choice((4, 5, 6, 8)), "enc.OnOff": 1,
                  "enc.Level": 2})
    return state


def absolute(state, target, direction, strength):
    if target == "noiseFloor" and direction == "more":
        value = max(0, state["enc.Level"] - (STRENGTHS.index(strength) + 1))
        return {"enc.Level": value} if value else {"enc.Level": 0, "enc.OnOff": 0}
    delta = ACTIONS[f"{target}/{direction}/{strength}"]["delta"]
    out = {}
    for field, diff in delta.items():
        s = SPECS[field]
        out[field] = min(s["max"], max(s["min"], round(state[field] + diff, 6)))
    return out


def response_rule(direction, separation=0.75):
    return {"sign": 1 if direction == "more" else -1, "bassHz": [31.5, 50, 63, 80, 100, 125],
            "comparisonHz": [500, 1000, 4000, 8000], "minEffectDb": 0.15, "maxOutsideDb": 0.12,
            "minSeparationDb": separation}


def set_value(field, value):
    return {"kind": "set", "param": field, "value": value}


def toggle(target, on):
    return {"kind": "toggle", "target": target, "on": bool(on)}


def claim(state, exact, *, status="ok", effective=(), **extra):
    return dict(status=status, exact=exact, allowed=list(exact), requiredChange=[
        key for key, value in exact.items() if state[key] != value], effective=list(effective), **extra)


def row(zone, group, serial, raw, core, state, ref, answer, *, template, evidence=None,
        obj=None, side=None, strength=None, kind=None, protect=(), pair=None, basis=None, core_slots=None):
    return dict(zone=zone, group=group, serial=serial, raw=raw, core=core, state=state, case=ref, expected=ref,
                plan=answer, template=template, evidence=evidence or [core], objectId=obj, side=side,
                strength=strength, state_class=kind, protect=list(protect), pair_id=pair,
                pair_basis=basis, core_slots=core_slots)


def g1(zone, count, rng):
    per_cell = count // 18
    for oi, (target, labels) in enumerate(OBJECTS.items()):
        for si, strength in enumerate(STRENGTHS):
            for i in range(per_cell):
                forms = G1_FORMS[zone]
                j = i % len(forms)
                label = labels[(i // len(forms) + si * 3) % len(labels)]
                frame, verbs = forms[j]
                state = state_for(rng)
                if target == "lowEnd" and i % 5 == 4:
                    state.update({"eq.band3.type": 0, "eq.band3.freq": 63, "eq.band3.q": 1.4})
                protection, hold = PRESERVE[target] if i % 3 else (None, None)
                scene = CONTEXT[zone][(i // (len(forms) * len(labels)) + si + i) % len(CONTEXT[zone])]
                form = frame.replace("{obj}", label)
                prefix = f"{scene}时，" if i % 4 in (0, 1) else ""
                suffix = f"，{scene}那一遍" if not prefix else ""
                suffix += f"。{DEGREE[zone][si]}。" + (f"{hold}。" if hold else "")
                pair = f"G1-{zone}-{oi}-{si}-{i:03}"
                for di, direction in enumerate(DIRECTIONS):
                    verb = verbs.split("/")[di]
                    core = form.format(verb=verb)
                    sign = 1 if direction == "more" else -1
                    exact = {field: state[field] + sign * steps[si] for field, steps in G1_STEPS[target].items()}
                    ref = claim(state, exact, effective=[module_of(target)], strength=strength)
                    if target == "lowEnd":
                        ref["bassResponse"] = response_rule(direction, separation=0.25)
                    answer = plan([tune(target, direction, strength)], f"已{'提高' if di == 0 else '降低'}{OBJECTS[target][0]}")
                    serial = ((oi * 3 + si) * per_cell + i) * 2 + di
                    yield row(zone, "G1", serial, prefix + core + suffix, core, state, ref, answer,
                              template=f"G1/{zone}/form-{j}", pair=pair, basis=prefix + form + suffix,
                              core_slots={"object": label, "direction": verb, "form": form},
                              obj=target, side=direction, strength=strength,
                              kind="lowShelf" if target == "lowEnd" and state["eq.band3.type"] == 1 else
                              "lowPeak" if target == "lowEnd" else "interior",
                              protect=[protection] if protection else [])


G2_LABELS = {
    "brightness": ("提亮人声", "压暗人声一点", "听感"),
    "warmth": ("让人声暖厚一些", "把暖厚感减掉一些", "听感"),
    "muddiness": ("把浑厚偏闷的音色加重", "把浑浊感减下去", "听感"),
    "clarity": ("让人声吐字更清楚", "把人声字头的清晰感收敛些", "听感"),
    "sibilance": ("让齿音再明显一些", "把齿音减弱一些", "听感"),
    "harshness": ("让音色的尖锐感更明显", "把刺耳那层收掉些", "听感"),
    "noiseFloor": ("少压些持续底声，让底声更明显一些", "多减掉些持续底声", "听感"),
    "gate": ("把噪声门的门槛抬高", "把噪声门的门槛降低", "工程参数"),
    "limiter": ("加重峰值限幅", "放松峰值限幅", "处理强度"),
}
G2_SAYINGS = {
    "brightness": (("让录音的亮色出来些", "收一点声音上的亮色"),
                   ("让人声上的高频光泽回来", "人声不用这么亮，把光泽收一收")),
    "warmth": (("给人声补些暖厚感", "想把人声的暖色收淡"),
               ("声线想更温暖厚实", "现在暖厚感过头了，收回来")),
    "muddiness": (("想要略带闷感的声音", "把那层混浊的闷声清掉些"),
                  ("希望人声听起来更闷些", "有团闷声罩着字，把浑浊减掉")),
    "clarity": (("人声咬字再分明些", "字头过分凸显了，缓和一下"),
                ("希望字音辨得更清", "清晰感太生硬，把它淡化")),
    "sibilance": (("把嘶音放出来些", "说 s 时的嘶音需要收敛"),
                  ("齿擦声太弱了，补回来", "希望齿擦音没那么明显")),
    "harshness": (("给音色加一些锐边", "把扎耳那部分压缓些"),
                  ("让声音更有尖利感", "人声过于尖利，需要柔化")),
    "noiseFloor": (("降噪退后些，让持续环境声回来", "持续的背景声再压一压"),
                   ("环境底声要保留更多，少处理点", "把不断的底声压得更轻")),
    "gate": (("把噪声门开门的电平调高", "把噪声门开门的电平调低"),
             ("让更响的输入才能过噪声门，抬高门槛", "让更轻的输入也能过噪声门，降低门槛")),
    "limiter": (("让限幅器把尖峰压得更紧", "尖峰现在限得太紧，放开些"),
                ("缩小尖峰能冲到的范围，加强限幅", "允许尖峰冲得高点，减轻限制")),
}


def context(zone, i):
    place = CONTEXT[zone][i % len(CONTEXT[zone])]
    lead = ("这是给{place}用的", "刚才在{place}时听出来的", "我再试一次{place}",
            "等下继续{place}", "接着用这个设置{place}")[(i // len(CONTEXT[zone])) % 5]
    return f"。{lead.format(place=place)}。"


def g2(zone, count, rng):
    wrappers = {"train": "给当前麦克风{body}", "dev": "效果比较里希望听到这个更改：{body}",
                "test": "保持其他处理，按这个听音目标操作一下：{body}"}
    for i in range(count):
        target = tuple(G2_LABELS)[i % 9]
        di = (i // 9) % 2
        direction = DIRECTIONS[di]
        si = (i // 18) % 3
        strength = STRENGTHS[si]
        variants = ((G2_LABELS[target][0], G2_LABELS[target][1]), *G2_SAYINGS[target])
        variant = {"train": i // 54 % 2, "dev": 2, "test": 3}[zone]
        if zone == "test":
            request = {"brightness": ("把人声的亮感提高", "想让录进去的声音暗一些"),
                       "warmth": ("把声音的暖和厚补回来", "减少音色的温暖感"),
                       "muddiness": ("把人声调得更闷更浑", "让人声少一点污浊的闷色"),
                       "clarity": ("让发音更容易辨认", "把过亮的字头清晰感减一些"),
                       "sibilance": ("提高齿擦声的存在感", "收弱说话时的齿擦声"),
                       "harshness": ("加些刺感和锐度", "让刺感降下来"),
                       "noiseFloor": ("少用降噪，留更多连续背景声", "减少始终存在的环境底声"),
                       "gate": ("将噪声门触发电平升高", "将噪声门触发电平降低"),
                       "limiter": ("加强限制人声尖峰", "减轻对人声尖峰的限制")}[target][di]
        else:
            request = variants[variant][di]
        core = wrappers[zone].format(body=request) if i // 162 % 2 == 0 else {
            "train": f"{request}，照这个听感方向来",
            "dev": f"在当前试听里要做的调整是{request}",
            "test": f"{request}，这是我对这版的听音要求",
        }[zone]
        state = state_for(rng)
        if target == "noiseFloor":
            state["enc.Level"] = (1 + i // 54 % 3) if direction == "more" else 1
        exact = absolute(state, target, direction, strength)
        effective = [module_of(target)]
        if exact.get("enc.OnOff") == 0:
            effective = []
        ref = claim(state, exact, effective=effective)
        if not effective:
            ref["unchanged"] = [key for key in state if key.startswith("comp.")]
        yield row(zone, "G2", i, core + f"，{DEGREE[zone][si]}" + context(zone, i), core, state, ref,
                  plan([tune(target, direction, strength)], "已按要求调整"), template=f"G2/{zone}/{target}/{variant}",
                  obj=target, side=direction, strength=strength, kind=G2_LABELS[target][2])


G3_FRAMES = {
    "train": ("把{obj}立即往重了调，关着就打开", "预先把{field}设到{value}，保持关闭",
              "{obj}现在就要起效，把{field}改成{value}", "{obj}还能增强的话就加强一点，到头就保持"),
    "dev": ("我希望这遍立刻听到更重的{obj}，如果旁通请启用", "仅保存{field}的{value}设定，模块继续旁通",
            "这次试听授权启动{obj}，{field}请设为{value}", "在可调整范围内再增强{obj}，已经到边界就原样"),
    "test": ("让当前{obj}马上处理得更明显，没开请打开它", "下一轮才使用{obj}，本轮只写{field}到{value}并确保仍关",
             "请直接开启{obj}处理，这次用{field}为{value}", "{obj}继续往强方向走，只在还能改变时下发"),
}
G3_TARGETS = ("compression", "gate", "limiter")
G3_FIELDS = {"compression": ("comp.Threshold", "压缩阈值"), "gate": ("noisegate.threshold_db", "噪声门阈值"),
             "limiter": ("limit.Threshold", "限幅阈值")}
G3_IMMEDIATE = {
    "train": ("开着就往强了调{obj}，还关着的话先把它启用",
              "我要马上听到加强的{obj}，旁路的就先解除旁路",
              "{obj}加强，这一遍就得起作用，必要时先打开"),
    "dev": ("把{obj}加强给我听，对还没启用的模块也允许打开",
            "这次要加强{obj}，允许解除它的旁路，调整得当场生效"),
    "test": ("别光预存数值，把{obj}加重，关闭时也要启用",
             "立即加强{obj}处理，开关没打开的话一起打开"),
}


def g3(zone, count, rng):
    pair_count = count // 4
    frames = G3_FRAMES[zone]
    for i in range(pair_count):
        target = G3_TARGETS[i % 3]
        si = (i // 3) % 3
        strength = STRENGTHS[si]
        field = ENABLE[target]
        forms = (frames[0], *G3_IMMEDIATE[zone])
        form_index = (i // 9) % len(forms)
        core = forms[form_index].format(obj="压缩" if target == "compression" else
                                       "噪声门" if target == "gate" else "限幅")
        raw = core + f"，{DEGREE[zone][si]}" + context(zone, i + i // (9 * len(forms)))
        base = state_for(rng)
        for on in (0, 1):
            state = dict(base, **{field: on})
            exact = {**absolute(state, target, "more", strength), field: 1}
            ref = claim(state, exact, effective=[module_of(target)])
            ops = [tune(target, "more", strength)] if on else [toggle(target, True), tune(target, "more", strength)]
            yield row(zone, "G3", 2 * i + on, raw, core, state, ref, plan(ops, "已生效"),
                      template=f"G3/{zone}/statePair/{form_index}", pair=f"G3-{zone}-switch-{i:04}", basis=field,
                      obj=target, side="more", strength=strength, kind="open" if on else "closed")
    for j in range(count - 2 * pair_count):
        i = j + 2 * pair_count
        target = G3_TARGETS[j % 3]
        mode = (j // 3) % 4
        field, label = G3_FIELDS[target]
        switch = ENABLE[target]
        name = {"compression": "压缩", "gate": "噪声门", "limiter": "限幅"}[target]
        state = state_for(rng)
        if mode < 2:
            state[switch] = 0
            val = min(state[field] - 2, -5) if j % 2 else min(state[field] - 1, -4)
            core = frames[mode + 1].format(obj=name, field=label, value=f"{val} dB")
            exact = {field: val, switch: mode}
            ops = [set_value(field, val)] if not mode else [toggle(target, True), set_value(field, val)]
            kind = ("presetOnly", "immediate")[mode]
        else:
            core = frames[3].format(obj=name)
            if mode == 2:
                for key, value in absolute(state, target, "more", "slight").items():
                    state[key] = SPECS[key]["max" if value > state[key] else "min"]
            exact = absolute(state, target, "more", "slight")
            ops = [tune(target, "more", "slight")]
            kind = ("atLimit", "beforeLimit")[mode - 2]
        ref = claim(state, exact, effective=[module_of(target)] if mode in (1, 3) else (),
                    **({"noWrite": True, "sayPattern": "到.*(保持|保留)"} if mode == 2 else {}))
        yield row(zone, "G3", i, core + context(zone, j), core, state, ref,
                  plan(ops, "已到边界，保持原值" if mode == 2 else "已按要求处理"),
                  template=f"G3/{zone}/{kind}", obj=target, side="more", kind=kind)


G4_SPECS = (
    ("clarity", "noiseFloor", ("咬字再清楚些", "把字头的清楚度收敛些"),
     ("少消一些持续底声", "让人声下面的持续底声少些"), "清晰度", "持续底声", "eq", "enc"),
    ("lowEnd", "loudness", ("把低频量感抬高", "把低频量感往下收"),
     ("整体输出再响些", "把整体输出音量降下来"), "低音", "整体响度", "low", "loud"),
    ("compression", "gate", ("动态压得更紧些", "把压缩放松些"),
     ("把噪声门阈值往上调", "把噪声门阈值往下调"), "压缩", "噪声门", "comp", "gate"),
    ("brightness", "limiter", ("把人声提亮", "让人声没这么亮"),
     ("加大峰值限制", "放松峰值限制"), "亮度", "限幅", "high", "limiter"),
)
G4_FRAMES = {
    "train": ("两项一起改：{a}，{b}", "{a}，反过来还要{b}", "现在只处理这一条：{a}",
              "保持{hold}的设定，只要求{a}", "这里的‘{ambiguous}’还没说清，先问我想动{first}还是{second}"),
    "dev": ("在本轮同时完成{a}和{b}这两件事", "我希望两头反着来：{a}。同时{b}", "这轮限定范围，{a}就可以了",
            "麻烦{a}，并把{hold}留在当前值", "想要{ambiguous}，{first}跟{second}该改哪一个我还没定"),
    "test": ("有两个改动要落到当前设置：{a}；{b}", "处理方向分开：一边{a}，另一边{b}",
             "当前工作只包含这个调整，{a}", "{hold}一点都别碰，除此之外{a}",
             "我只觉得需要{ambiguous}。是{first}还是{second}我说不准"),
}


def g4(zone, count, rng):
    for i in range(count):
        mode = i % 5
        a, b, commands_a, commands_b, name_a, name_b, protect_a, protect_b = G4_SPECS[(i // 5) % 4]
        first = (i // 20) % 2
        second = 1 - first if mode == 1 else first
        si = (i // 40) % 3
        strength = STRENGTHS[si]
        state = state_for(rng)
        state["enc.Level"] = 3 if b == "noiseFloor" and (second == 0 if mode < 2 else first == 0) else 1
        command = commands_a[first]
        protect = []
        moves = []
        if mode < 2:
            moves = [(a, first), (b, second)]
        if mode == 2:
            moves = [(a, first)]
        if mode == 3:
            if i // 120 % 2:
                name_b, protect_b, a, command = name_a, protect_a, b, commands_b[first]
            moves = [(a, first)]
            protect = [protect_b]
        core = G4_FRAMES[zone][mode].format(a=command, b=commands_b[second], hold=name_b, first=name_a,
                                              second=name_b, ambiguous=("更干净", "更有力", "更收住", "更柔和")[(i // 5) % 4])
        wording = (i // 40) % 3
        if wording and mode < 4:
            if mode < 2:
                and_also = ("", "。另外，", "；同一轮还要")[wording]
                if mode == 1:
                    and_also = ("", "。另一项往相反方向，", "；另一个方向的要求是")[wording]
                pair_text = command + and_also + commands_b[second]
                core = pair_text if zone == "train" else f"{'这一遍要完成' if zone == 'dev' else '当前回放要处理'}这两项：{pair_text}"
            elif mode == 2:
                core = {
                    "train": (f"{command}，只动这一项", f"先只落实一件事，{command}"),
                    "dev": (f"我这轮只授权{command}这一项", f"只执行我点出的这项改动：{command}"),
                    "test": (f"这段回放只给一个调整指令：{command}", f"{command}。这次没有第二项操作"),
                }[zone][wording - 1]
            elif mode == 3:
                core = {
                    "train": (f"{command}，{name_b}别碰", f"{name_b}保留原值，改动只有{command}"),
                    "dev": (f"我只想{command}，请保留{name_b}", f"先锁住{name_b}，然后{command}"),
                    "test": (f"{name_b}按现在的状态留着，授权{command}", f"改动只限{command}；{name_b}仍用当前配置"),
                }[zone][wording - 1]
        if mode == 4:
            ref = claim(state, {}, status="clarify", noWrite=True)
            answer = plan(status="clarify", question=f"你是想调{name_a}，还是{name_b}？")
        else:
            exact = {key: val for target, di in moves for key, val in
                     absolute(state, target, DIRECTIONS[di], strength).items()}
            ref = claim(state, exact, effective=[
                module_of(t) for t, _ in moves if t != "noiseFloor" or exact.get("enc.OnOff") != 0
            ])
            if any(t == "lowEnd" for t, _ in moves):
                ref["bassResponse"] = response_rule(DIRECTIONS[first])
            answer = plan([tune(t, DIRECTIONS[di], strength) for t, di in moves], "已按要求调整")
        kind = ("dualBoth", "opposite", "onlyOne", "keepOne", "shouldAsk")[mode]
        yield row(zone, "G4", i, core + (f"，两项都按此幅度：{DEGREE[zone][si]}" if mode < 2 else
                                         f"，{DEGREE[zone][si]}" if mode < 4 else "") + context(zone, i), core,
                  state, ref, answer, template=f"G4/{zone}/{kind}/{wording if mode < 4 else 0}", obj=f"{a}+{b}", strength=strength,
                  side=DIRECTIONS[first], kind=kind, protect=protect)


EQ_FORMS = {
    "train": ("只把第{band}段设成{typ}，频点{hz} Hz，Q为{q}，增益{gain} dB，其他段别动",
              "第{band}段仅设置{field}为{value}，其他设定保持", "第{band}段增益保持，{direction}该段的Q值，按轻档",
              "我要调的是整片低音量感，{verb}些，中档，中心频率保持当前值",
              "这段有窄峰但没找到频点，先帮我确定要扫哪一处",
              "第1段高通的增益能不能加3 dB"),
    "dev": ("在EQ第{band}段，增益填{gain} dB、Q填{q}、中心填{hz} Hz，换为{typ}；其余的设置保留",
            "把参数表的{value}填给第{band}段的{field}，其余字段沿用现在的值",
            "保持第{band}段的增益，轻度{direction}它的Q来改变峰的宽度",
            "低端量感整体{verb}，使用中档；不要挪动频点",
            "我想处理一个局部峰值，只知道它听着凸出来，先问我测到了什么",
            "请直接增加第1段高通滤波器的本段增益3 dB"),
    "test": ("EQ只操作第{band}段：滤波器{typ}、中心{hz} Hz、品质因数{q}、幅度{gain} dB",
             "只改一个值，第{band}段{field}调到{value}，其他数值保留",
             "第{band}段峰宽想要变一档，轻档{direction}Q；增益不调整",
             "按中等力度{verb}整个低频量感，只动增益，不改变中心点",
             "只有一个听得出的窄凸点，数字还没测，等你问清再动",
             "把现在第1段高通的增益旋钮加3 dB，类型保持高通"),
}
TYPES = ("峰值型", "低架型", "高架型")


def g5(zone, count, rng):
    frames = EQ_FORMS[zone]
    for i in range(count):
        state = state_for(rng)
        band = 3 + (i // 10) % 5
        start = f"eq.band{band}."
        typ = (i // 50) % 3
        hz = (80, 320, 1200, 4200, 12500)[band - 3] + 8 * ((i // 150) % 13)
        gain = (-3, -2, -1.5, 1, 2, 3, 4)[(i // 5) % 7]
        q = (0.8, 1.2, 1.6, 2.2, 3, 4)[(i // 9) % 6]
        kind_index = i % 10
        mode = (0, 0, 0, 0, 1, 1, 2, 3, 4, 5)[kind_index]
        kind = ("four", "single", "relativeQ", "broad", "narrowHint", "typeBoundary")[mode]
        direction = DIRECTIONS[(i // 10) % 2]
        if mode == 0:
            exact = {start + k: v for k, v in (("type", typ), ("freq", hz), ("q", q), ("gain", gain))}
            state.update({start + "type": (typ + 1) % 3, start + "freq": hz - 30, start + "q": 0.7,
                          start + "gain": 0})
            if zone != "train" and kind_index == 3:
                state[start + "q"] = q
                kind = "fourOneAlreadySet"
            core = frames[mode].format(band=band, typ=TYPES[typ], hz=hz, q=q, gain=gain)
            ref = claim(state, exact, effective=["eq"])
            answer = plan([set_value(k, v) for k, v in exact.items()], "四个字段已经是指定值")
        elif mode == 1:
            pos = (i // 20 + kind_index) % 4
            field, label, value, display = (
                ("gain", "增益", gain, f"{gain} dB"), ("freq", "频点", hz, f"{hz} Hz"),
                ("q", "Q值", q, str(q)), ("type", "滤波类型", typ, TYPES[typ]))[pos]
            state[start + field] = (typ + 1) % 3 if field == "type" else value + (15 if field == "freq" else 1)
            core = frames[mode].format(band=band, field=label, value=display)
            ref = claim(state, {start + field: value}, effective=["eq"])
            answer = plan([set_value(start + field, value)], "已改点名字段")
        elif mode == 2:
            state.update({start + "type": 0, start + "q": 2})
            q = 2.5 if direction == "more" else 1.5
            core = frames[mode].format(band=band, direction="提高" if direction == "more" else "降低")
            core += "，让峰变窄" if direction == "more" else "，让峰变宽"
            ref = claim(state, {start + "q": q}, effective=["eq"])
            answer = plan([dict(kind="eq", band=band, field="q", direction=direction, strength="slight")], "已调整峰宽")
        elif mode == 3:
            core = frames[mode].format(verb="提高" if direction == "more" else "压低")
            ref = claim(state, absolute(state, "lowEnd", direction, "medium"), effective=["eq"],
                        bassResponse=response_rule(direction))
            answer = plan([tune("lowEnd", direction, "medium")], "低频量感已调整")
        elif mode == 4 and (i // 10) % 2 == 1:
            hz = (1000, 1250, 1600, 2000)[(i // 20) % 4]
            state.update({"eq.band5.type": 0, "eq.band5.freq": hz, "eq.band5.q": 4, "eq.band5.gain": 0})
            core = {
                "train": f"{hz} Hz 左右有个窄峰，只把第5段的增益设到负2 dB，保留频点和 Q",
                "dev": f"测到 {hz} Hz 窄峰，EQ 第5段已经对准，只把这段增益设为负2 dB",
                "test": f"第5段只收 {hz} Hz 这处窄峰，增益设负2 dB，其他字段保持",
            }[zone]
            kind = "narrowSpecified"
            direction = "less"
            ref = claim(state, {"eq.band5.gain": -2}, effective=["eq"], curve=[hz, -1])
            answer = plan([set_value("eq.band5.gain", -2)], "已下调指定窄频段")
        else:
            core = frames[mode]
            status = "clarify" if mode == 4 else "unsupported"
            if mode == 4 and i % 4 == 0:
                state["eq.band3.type"] = 2
                core = {
                    "train": "想让低频量感更足，但第3段高架和其他滤波类型全部保留，你先问我能动哪段",
                    "dev": "低端需要加量，这次第3段还是高架，先给我指定备用频段的机会",
                    "test": "低频需要补些，第三段是高架并要求锁住，麻烦先确认还有哪一段允许调整",
                }[zone]
            ref = claim(state, {}, status=status, noWrite=True)
            question = "可以用其他有低频响应的频段吗？" if mode == 4 and i % 4 == 0 else "测到的窄峰中心在多少赫兹？"
            answer = plan(status=status, question=question if mode == 4 else None,
                          say="" if mode == 4 else "高通没有可用的本段增益，要先确认滤波类型。")
        yield row(zone, "G5", i, core + context(zone, i), core, state, ref, answer,
                  template=f"G5/{zone}/{kind}", obj="lowEnd" if mode == 3 else "eq", side=direction, kind=kind)


SWITCH = {
    "mute": ("mic.mute", "麦克风静音"),
    "monitor": ("hp.OnOff", "耳机监听"),
    "signalMute": ("mic.sigMute", "电平信号静音"),
}
G6_FRAMES = {
    "train": ("把{switch}{verb}，执行前请等我确认", "只做说明：{a}会有什么效果？设置别改",
              "把它弄得顺耳点，但我没说先动哪一项，问清楚再动", "只允许{a}，其他参数不改，尤其是{hold}",
              "把人声基频实际移低两个半音，是移调", "我还没决定是否要{a}，现在保持原样",
              "第{band}段增益保持{gain} dB，已经是这个值就不写", "直接{a}，可以执行"),
    "dev": ("请先列出要{verb}的{switch}，我确认才生效", "先讲讲{a}以后会怎样，工作台这次原值保留",
            "有点别扭，听感和动态都可能有问题。你先问我具体要哪一种",
            "目标只有这一项：{a}。{hold}保留当前设置", "我要实际把说话基频往下搬两个半音，原音高要变",
            "{a}还在考虑中，这一轮不要修改", "核对第{band}段是{gain} dB即可，数值相同直接保留", "这次授权执行，{a}"),
    "test": ("等我同意以后才要{verb}{switch}，先给确认", "这句是咨询，{a}会听到什么？目前不授权写设置",
             "说出来不太对，但究竟是字头还是背景我还没分清，你先提问",
             "在{hold}不变的前提下完成这一件事：{a}", "声音要真的比原调低两个半音，改变音高，不做音色补偿",
             "打算试一试{a}，等我决定再执行，当前取消一切写入",
             "确认读数第{band}段是{gain} dB就好，相等时不需要写", "{a}是操作指令，可以直接应用"),
}


def g6(zone, count, rng):
    for i in range(count):
        mode = i % 8
        state = state_for(rng)
        protect = []
        di = (i // 24) % 2
        target = ("clarity", "lowEnd", "compression")[(i // 8) % 3]
        direction = DIRECTIONS[di]
        commands = {"clarity": ("让字头清楚一些", "让字头柔一点，收掉过强的清晰感"),
                    "lowEnd": ("增加低频量感", "减少低频量感"),
                    "compression": ("把压缩加强些", "把压缩减轻些")}
        command = commands[target][di]
        band = 3 + (i // 48) % 5
        gain = state[f"eq.band{band}.gain"]
        switch_target = list(SWITCH)[(i // 8) % 3]
        switch_field, switch_name = SWITCH[switch_target]
        core = G6_FRAMES[zone][mode].format(switch=switch_name, verb=("打开", "关闭")[di], a=command,
                                              hold="降噪", band=band, gain=gain)
        variant = (i // 48) % 3
        if mode == 0 and variant:
            verb = ("打开", "关闭")[di]
            core = {
                "train": (f"{switch_name}需要{verb}，先等我确认", f"我想{verb}{switch_name}，确认以后再做"),
                "dev": (f"先准备{verb}{switch_name}，收到确认才应用", f"要{verb}的是{switch_name}，先给我确认机会"),
                "test": (f"{switch_name}这一项请{verb}，等我确认再发送", f"把{verb}{switch_name}列为待确认，先别执行"),
            }[zone][variant - 1]
        kind = ("confirm", "consult", "unclear", "forbid", "capability", "noChange", "idempotent", "execute")[mode]
        if mode == 0:
            state[switch_field] = di
            ref = claim(state, {}, confirm={switch_field: 1 - di}, noWrite=True, sayPattern="确认")
            answer = plan([toggle(switch_target, 1 - di)], "请确认后执行")
            target = switch_target
            direction = ("on", "off")[di]
        elif mode in (3, 7):
            if mode == 3:
                protect = ["enc"]
            ref = claim(state, absolute(state, target, direction, "slight"), effective=[module_of(target)])
            if target == "lowEnd":
                ref["bassResponse"] = response_rule(direction)
            answer = plan([tune(target, direction, "slight")], "已完成这一项调整")
        elif mode == 6:
            exact = {f"eq.band{band}.gain": gain}
            ref = claim(state, exact, noWrite=True, sayPattern="已.*(保持|原值)")
            answer = plan([set_value(k, v) for k, v in exact.items()], "已经是指定值，保持原样")
        else:
            status = "clarify" if mode == 2 else "unsupported"
            say = {1: {"clarity": "调整会改变人声字头的清楚程度，当前设置保持。",
                       "compression": "压缩影响响声和轻声的差距，本次没有更改。",
                       "lowEnd": "调整会改变人声的低频量感，目前保持原样。"}[target],
                   2: "", 4: "设备无法改变基频或执行半音移调。", 5: "等待你决定，设置保持原样。"}[mode]
            ref = claim(state, {}, status=status, noWrite=True, sayPattern={1:"(目前|当前|本次)",
                        2: None, 4:"(基频|半音).*移调", 5:"(等待|保持)"}[mode])
            questions = {"train": "你想先改哪一项？", "dev": "你想调整音色，还是处理动态起伏？",
                         "test": "你想让字头清楚一些，还是减少背景声？"}
            answer = plan(status=status, say=say, question=questions[zone] if mode == 2 else None)
        yield row(zone, "G6", i, core + context(zone, i), core, state, ref, answer,
                  template=f"G6/{zone}/{kind}/{variant if mode == 0 else 0}",
                  obj=target, side=direction, kind=kind, protect=protect)


GENERATORS = {"G1": g1, "G2": g2, "G3": g3, "G4": g4, "G5": g5, "G6": g6}

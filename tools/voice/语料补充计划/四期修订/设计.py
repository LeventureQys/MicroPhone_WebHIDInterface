"""语义设计。每个证据槽与目标相连；保留条件、数值和声学方向在执行器运行前确定。"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
V1 = ROOT.parent / "四期交付"
VOICE = ROOT.parents[1]
SPECS = json.loads((VOICE / "schema/targets.json").read_text(encoding="utf-8"))["paramSpecs"]
BASE = {key: value["default"] for key, value in SPECS.items()}
LEX = {p: json.loads((V1 / f"工具/词库/{p}.json").read_text(encoding="utf-8")) for p in "ABCDEF"}
QUOTAS = {
    "A": {"dual":9000,"voice":7500,"noise":7500,"exception":6000},
    "B": {"dual":9000,"body":7200,"dyn":4800,"exception":3000},
    "C": {"during":6000,"pauses":5000,"peak":4000,"object":3000},
    "D": {"narrow":6000,"four":4000,"single":4000,"broad":4000},
    "E": {"goal":6000,"protect":6000,"ambiguous":3000,"boundary":3000},
    "F": {"single":2400,"scene":1200,"confirm":1600,"undo":1200,"consult":2000,"tone":1600,"forbid":2000},
}
STYLES = "御姐 萝莉 正太 青叔 磁性 低沉 清冷 沙哑".split()
# 开发和预留评测分别采用不同声源、任务语境和证据措辞。它们仍属于同一作者的合成集。
CONTEXT = {
    "train": list(dict.fromkeys(LEX["A"]["scene"]+LEX["B"]["scene"]+LEX["C"]["scene"])),
    "dev": ["给展柜做藏品导览","用便携机采访修复师","讲解修复前后的照片","边翻画册边配讲解","整理展厅采访的回放","给志愿讲解员留段示范","给导览耳机留介绍","博物馆闭馆后补录"],
    "test": ["录制航海日志","给轮班船员留交接语音","回听舱内对讲","在船员餐厅录口述史","通过舱门内线作说明","录船上广播的样带","给海事展做甲板解说","核对值班员的语音记录"],
}
HELD = {
    "clarity.more": ("听得到人在说但分不清字尾|嘴型很近可字听着在展柜后面|词和词贴成了一片", "报船名时声在却辨不出字|话像从舱壁另一边传来|辅音都缩在元音后面"),
    "clarity.less": ("每个字都顶到参观者耳边|解说贴脸得难受|人声冲得盖住别的一切","报读像贴着对讲耳机吼|每个字都直往耳膜上撞|声音近得失去距离"),
    "noiseFloor.less": ("我开口时排风的嗡声也跟着每个字|讲解时冷柜马达全程铺在下面|讲话的时候换气扇仍盖着我","念交接事项时柴油机一直垫在下面|说话时舱内通风声跟着全句|开口后风管的嗡鸣仍盖着话"),
    "warmth.more": ("旁白干薄得只剩一层皮|同一个人听着瘦了一圈|声线中间像掏空了","报读声音像只有纸面没有厚度|喉音空落落的|人声骨架在但没有肉"),
    "warmth.less": ("低处堆得像隔着两层布|声线厚得把字裹起来|中低挤在一起太沉","船员嗓音厚得像塞着棉絮|字周围堆着沉甸甸的一圈|嗓音厚重过头了"),
    "compression.more": ("讲到一半忽然很响后半句又听不见|同段解说得来回拧音量|起句和收句音量差得远","报数忽响忽轻要一直扶着音量旋钮|说话一靠近声音就冲出来一退就没|同一段交接半句响半句轻"),
    "gate.more": ("不说话时展台按键声全漏过来|句间空档能听清敲桌面|停顿时的翻页声开着口子","换班报读停下来时表笔敲击声全漏进来|不讲话的空档传来碰杯声|停口时键盘声一直透出来"),
    "gate.less": ("讲解的最后一个尾音总被切掉|小声叙述的开头少一截|轻声收尾像被剪走","轻念的船名尾字消失了|压低嗓门时话头被截掉|轻声结束时最后一截收不到"),
    "limiter.more": ("突然提高嗓门时峰头爆裂|短促喊声的尖峰劈了|笑出声的头一下爆开","一喊口令最响那下炸了|短促警示语的开头碰顶|大声应答时顶端噼啪一下"),
}
REFERENCE = {
    "clarity.more":("eq","eq.band5.gain",1,"字更清楚"),"clarity.less":("eq","eq.band5.gain",-1,"人声往后一点"),
    "noiseFloor.less":("enc","enc.Level",1,"压低持续底声"),"warmth.more":("eq","eq.band3.gain",1,"声音厚一些"),
    "warmth.less":("eq","eq.band3.gain",-1,"减轻厚重感"),"compression.more":("comp","comp.Threshold",-1,"稳住强弱"),
    "gate.more":("gate","noisegate.threshold_db",1,"收住停顿杂声"),"gate.less":("gate","noisegate.threshold_db",-1,"放过轻声尾音"),
    "limiter.more":("limiter","limit.Threshold",-1,"护住突发峰值"),
}
ENABLE = {"comp":"comp.Enable","gate":"noisegate.Enable","limiter":"limit.Enable","enc":"enc.OnOff"}
FREQ = {3:[50,63,80,100,125],4:[180,250,315,400,500],5:[800,1000,1250,1600,2000],6:[2500,3150,4000,5000,6300],7:[8000,10000,11200,12500,14000]}
TYPE = ["峰值","低架","高架"]
HOLD = {"eq":"厚薄和明暗保持原样","enc":"周围那层声响请留着","comp":"大声轻声的表演要保留","high":"高频别动","mic":"麦克风要一直收音","loud":"总音量留在原来的位置","gate":"停顿的收尾照旧"}
MODE = {"train":["回放时","刚才听了一遍","戴耳机听","对照原声","正式录之前","试了两遍","从扬声器里听","把刚才那段重播"],"dev":["讲解员反馈","参观者戴上耳机后说","请根据这段试听处理","试听员在表格里记了"],"test":["值班记录上写着","交接班的人提到","从舱内回话里听到","船员让我转述"]}
def select(r, split, key):
    if split == "train":
        bank = next((LEX[p]["symptom"][key] for p in "ABC" if key in LEX[p]["symptom"]), None)
        # These clauses imply a different diagnosis, or explicitly say that the other goal
        # has already been met. They can't serve as independent positive cues in a dual case.
        excluded = {
            "clarity.more":["底子干净","底声没了","噪声一清","人声被压成","没轻重","没有轻重","慢半拍","小一号","安静下来","句尾塌","没筋骨"],
            "noiseFloor.less":["人声其实够清楚","我停嘴了","像有条纱","压缩机"],
            "warmth.more":["砂纸","发涩","水汽"],
            "compression.more":["笑起来就炸","音量就蹦太高","冲到顶"],
        }
        bank=[clause for clause in bank if not any(w in clause for w in excluded.get(key,()))]
    else:
        bank = HELD[key][int(split=="test")].split("|")
    return r.choice(bank)

def plan(ops=(), say="", status="ok", question=None):
    out = dict(v=1, status=status, ops=list(ops), say=say, confidence=1 if status=="ok" else 0.75)
    if question:
        out["question"] = question
    return out

def setop(field, value):
    return dict(kind="set",param=field,value=value)

def design(pkg, bucket, split, r, paired=False):
    """Produce one case or a contrast pair. Only the decisive evidence/state differs across sides."""
    context, hearing = r.choice(CONTEXT[split]), r.choice(MODE[split])
    phrasing=r.randrange(6)
    strength = r.choice(["slight","medium","strong"])
    degree = r.choice({"slight":["只需轻轻修","先少动一点","轻轻试试"],"medium":["按平常的力度就行","按中等程度处理","适度处理"],"strong":["改善幅度想明显一些","这次想听出明显区别","请重一些"]}[strength])
    state = dict(BASE)
    state.update({"comp.Enable":r.randrange(2),"comp.Threshold":r.choice([-8,-13,-18,-24]),"comp.Rate":r.choice([2,3,4,5]),
        "enc.OnOff":r.randrange(2),"enc.Level":r.choice([0,1,2]),"noisegate.Enable":r.randrange(2),
        "noisegate.threshold_db":r.choice([-54,-48,-42,-36]),"limit.Enable":r.randrange(2),"limit.Threshold":r.choice([-2,-5,-9])})
    if not state["enc.OnOff"]: state["enc.Level"]=0
    for n in range(3,8):
        state[f"eq.band{n}.gain"]=r.choice([-1.5,0,1,2])
    def case(body, answer, expect, proof=(), protect=(), snapshot=None):
        # Fields common to both sides are chosen outside this function.
        st=state if snapshot is None else snapshot
        if split!="train":
            dev=split=="dev"
            exact=expect.get("exact",{})
            held_names={"gain":"增益","freq":"频点","q":"Q 值","type":"滤波类型"}
            if pkg=="D" and exact and not expect.get("curve"):
                first=next(iter(exact)); band=first.split(".")[1][4:]
                fields=[]
                for key,v in exact.items():
                    name=key.split(".")[-1]
                    unit={"gain":" dB","freq":" Hz","q":"","type":""}[name]
                    fields.append(held_names[name]+(TYPE[v] if name=="type" else f" {v}{unit}"))
                body=(f"请在第 {band} 段逐项填入"+ "、".join(fields)+"，未点名的格子保留" if dev else
                      f"把表里第 {band} 段校到这个读数："+ "，".join(reversed(fields))+"，剩余设置照原样")
            elif pkg=="D" and expect.get("curve"):
                hz,sign=expect["curve"]
                flaw=("人声扫过这里就空了一小块" if sign==1 else "听见一小块鼓出来") if dev else ("报读频谱上有一处窄谷" if sign==1 else "报读频谱上有一处窄尖峰")
                op=answer["ops"][0]
                details="" if expect["implicitEq"] else f"，请用第 {op['param'].split('.')[1][4:]} 段，Q 值 {answer['ops'][1]['value']}"
                body=f"{hz} Hz，{flaw}{details}，轻轻修正，上下一个八度的响应都保留"
            elif pkg=="D" and answer["status"]=="clarify":
                body="听着某一截在响，但我还没找到频率，先帮我判断" if dev else "舱里有一处共鸣，我没扫出位置，先不要猜频点"
            elif pkg=="E" and bucket=="ambiguous":
                word=expect["style"]; body=f"听众留言只写了「{word}」，我拿不准他具体喜欢哪一点" if dev else f"同事要我把嗓子弄成{word}，没提厚薄或音高"
            elif pkg=="E" and bucket=="boundary":
                word=expect["style"]; body=f"要{word}那种感觉，我的硬要求是整体降两个半音，别用别的效果代替" if dev else f"所谓{word}我只指基频移调，电子设备能实现吗？先不要写设置"
            elif pkg=="F" and bucket=="confirm":
                key,v=next(iter(expect["confirm"].items())); zh={"mic.mute":"麦克风静音","hp.OnOff":"监听","mic.sigMute":"电平信号静音"}[key]
                body=(f"把{zh}的开关拨到{'开' if v else '关'}" if dev else f"交接单上要求{'启用' if v else '停用'}{zh}，请照办")
            elif pkg=="F" and bucket=="undo":
                band=next(iter(expect["undo"])).split(".")[1][4:]
                body=f"刚才调第 {band} 段那次撤回" if dev else f"恢复第 {band} 段上一次操作前的读数"
            elif pkg=="F" and bucket in ("scene","tone"):
                zh=body.removeprefix("应用").removesuffix("预设")
                body=f"设置里我选中的是{zh}，帮我切过去" if dev else f"交接时约定用{zh}，请载入它"
            elif pkg=="F" and bucket=="consult":
                body=(proof[0]+"？先给解释，手别动设置" if dev else "我需要答复这个问题："+proof[0]+"？机器维持原样")
            elif exact:
                key,v=next(iter(exact.items())); zh="压缩阈值" if key.startswith("comp") else "限幅阈值"
                body=f"预填{zh}为 {v} 分贝，模块开关留在现位" if dev else f"交接单的{zh}写的是 {v} dB，仅写阈值，别切开关"
            elif pkg in ("A","C") and expect.get("noWrite") and answer["status"]=="ok":
                body=proof[0]+("，如果环境降噪已经满档就到此为止" if dev else "，环境降噪到头就算了，其他一概别补")
            elif pkg in ("A","C") and expect.get("noWrite"):
                original="，".join(proof)
                if answer["status"]=="clarify":
                    body=original+("，我没弄清是环境还是人声，先问我" if dev else "，不知道问题在哪，先问我听到了什么")
                else:
                    body=original+("，只作为现场记录，这一轮不用调" if dev else "，留作对照的原声，这一轮不用调")
        if split=="train":
            words=[f"{context}，{hearing}，{body}。",f"{context}：{body}。",
                   f"{body}。这是我{context}听到的。",f"{hearing}，{body}。",
                   f"{body}。",f"{context}，{body}。"][phrasing]
        elif split=="dev": words=f"{context}。{hearing}：{body}。"
        else: words=f"{hearing}，{body}。这是{context}时的情况。"
        return dict(text=words,core=body,state=dict(st),plan=answer,
                    evidence=list(proof),protect=list(protect),reference=expect,scenario=context)
    def adjust(keys, clauses, keep, st):
        ops=[]; names=[]; signed={}; mods=[]
        for k in keys:
            target,direction=k.split(".")
            mod,field,sign,short=REFERENCE[k]
            if mod in ("comp","gate","limiter") and not st[ENABLE[mod]]:
                ops.append(dict(kind="toggle",target=target,on=True))
            ops.append(dict(kind="tune",target=target,direction=direction,strength=strength))
            signed[field]=sign; mods.append(mod); names.append(short)
        text="，".join([*clauses,*[HOLD[h] for h in keep],degree])
        return case(text,plan(ops,"，".join(names)),dict(modules=mods,signed=signed),clauses,keep,st)
    def symptom(keys, keep, change=None):
        lines=[select(r,split,k) for k in keys]
        if len(keys)>1 and r.randrange(2): keys=keys[::-1]; lines=lines[::-1]
        a=adjust(keys,lines,keep,state)
        if not paired: return [a]
        if change:
            keys2=[change if k==keys[0] else k for k in keys]
            return [a,adjust(keys2,[select(r,split,change),*lines[1:]],keep,state)]
        # Flip exactly one relevant enable bit. Keep an already-set level when switching ENC.
        field=next(ENABLE[REFERENCE[k][0]] for k in keys if REFERENCE[k][0] in ENABLE)
        second={**state,field:1-state[field]}
        return [a,adjust(keys,lines,keep,second)]
    if pkg=="A":
        if bucket=="dual":
            if split=="train" and r.random()<0.25:
                keep=[r.choice(["mic","comp","loud"])]
                left=select(r,split,"clarity.more"); right=select(r,split,"noiseFloor.less")
                clues=[f"等屋里安静才听出{left}",f"恢复正常录音以后{right}"]
                if r.randrange(2): clues=clues[::-1]
                return [adjust(["clarity.more","noiseFloor.less"],clues,keep,state)]
            return symptom(["clarity.more","noiseFloor.less"],[r.choice(["mic","comp","loud"])])
        if bucket=="voice": return symptom(["clarity.more"],["enc"],"clarity.less")
        if bucket=="noise": return symptom(["noiseFloor.less"],["eq"])
    if pkg=="B":
        if bucket=="dual": return symptom(["warmth.more","compression.more"],[r.choice(["high","mic","loud"])])
        if bucket=="body": return symptom(["warmth.more"],["comp"],"warmth.less")
        if bucket=="dyn": return symptom(["compression.more"],["eq"])
    if pkg=="C":
        if bucket=="during": return symptom(["noiseFloor.less","gate.more"] if r.random()<0.72 else ["noiseFloor.less"],["loud"])
        if bucket=="pauses":
            state["noisegate.Enable"]=1
            return symptom(["gate.more"],["enc"],"gate.less")
        if bucket=="peak": return symptom(["limiter.more"],["eq"])
    if (pkg,bucket) in [("A","exception"),("C","object")]:
        if pkg=="A" and r.random()<0.45:
            state.update({"enc.OnOff":1,"enc.Level":3})
            clue=select(r,split,"noiseFloor.less")
            body=f"{clue}，只准继续用现有的环境降噪，到顶就保持"
            return [case(body,plan([dict(kind="tune",target="noiseFloor",direction="less",strength="slight")],"降噪已到顶"),dict(noWrite=True),[clue],["eq"])]
        what=r.choice(["翻稿子的声音","机箱的响声","远处的谈话声","桌面敲击声","门外的脚步声"])
        if pkg=="C":
            if r.randrange(2):
                event=r.choice(["拍摄时的现场声要给剪辑师对点","这段是给后期留的房间底样","我正在给同事示范这个声音"])
                return [case(f"{what}是现场情况，{event}，这一轮不用调",plan(say="保留现场声音",status="unsupported"),dict(noWrite=True),[what,event])]
            event=r.choice(["停下话头才能听清它","我说话的时候也听见它","回放里只有开头那一下"])
            return [case(f"{event}，我怀疑是{what}，还分不出是背景还是说话的问题，先问我",plan(status="clarify",question="换到安静处说同一句，还会听到这个问题吗？"),dict(noWrite=True),[what,event])]
        if r.randrange(2):
            return [case(f"{what}是我在解释现场，麦克风这一轮不用调",plan(say="保留现在的设置",status="unsupported"),dict(noWrite=True),[what])]
        return [case(f"听着有点不对，暂时搞不清是{what}盖住我还是字本身不实，先问我",plan(status="clarify",question="安静下来后，字还是听不清吗？"),dict(noWrite=True),[what])]
    if pkg=="B" and bucket=="exception":
        value=r.randint(-40,-5); state["comp.Enable"]=0
        return [case(f"压缩先关着，阈值预置成 {value} dB，开关留给我",plan([setop("comp.Threshold",value)],"预置阈值，压缩保持关闭"),dict(exact={"comp.Threshold":value},only=["comp.Threshold"]),["压缩先关着"])]
    if pkg=="D":
        band=r.choice(list(FREQ)); base=f"eq.band{band}."; hz=r.choice(FREQ[band])
        q=r.choice([3,3.5,4,4.5,5]); gain=r.choice([-4,-3,-2,1.5,2,3,4])
        if bucket=="narrow":
            if 2*hz>20000: hz=r.choice([8000,10000])
            # Relocating a live boost can invert the centre response. Keep non-flat starting curves
            # with the selected band already centred, or relocate a flat band. Verify both cases by curve.
            state[base+"type"]=0
            if r.randrange(2): state[base+"gain"]=0
            else: state[base+"freq"]=hz; state[base+"q"]=q
            implicit=r.random()<0.46
            if implicit and r.randrange(4)==0:
                # Also exercise a non-flat band that starts away from the problem frequency.
                state[base+"freq"]=r.choice(FREQ[band])
                state[base+"type"]=r.choice([0,1,2])
                state[base+"gain"]=r.choice([-2,-1,1,2])
            def narrow(up):
                symptom=r.choice(["那一小条有个凹口","窄窄一条陷进去了"]) if up else r.choice(["那一小条鼓起来了","窄窄一条顶出来"])
                scope="只轻修那里，两边一个八度处基本保持"
                direction="more" if up else "less"
                if implicit:
                    body=f"{hz} 赫兹{symptom}，{scope}"
                    actions=[dict(kind="eq",centerHz=hz,field="gain",direction=direction,strength="slight")]
                else:
                    body=f"{hz} 赫兹{symptom}，用第 {band} 段，Q 取 {q}，{scope}"
                    actions=[setop(base+"freq",hz),setop(base+"q",q),dict(kind="eq",band=band,field="gain",direction=direction,strength="medium")]
                ref=dict(curve=[hz,1 if up else -1],only=[base+k for k in ("freq","q","gain","type")],implicitEq=implicit)
                if not implicit: ref["exact"]={base+"freq":hz,base+"q":q}
                return case(body,plan(actions,"修正指定窄带"),ref,[symptom])
            up=r.randrange(2)
            return [narrow(up),narrow(not up)] if paired else [narrow(up)]
        if bucket=="four":
            ty=r.randrange(3); q=r.choice([0.7,1.2,1.5,2,3])
            def four(g):
                vals={base+"type":ty,base+"freq":hz,base+"q":q,base+"gain":g}
                return case(f"第 {band} 段设{TYPE[ty]}，频点 {hz} 赫兹，Q 值 {q}，增益 {g} 分贝，其他段别动",plan([setop(k,v) for k,v in vals.items()],"已设置这段的四项参数"),dict(exact=vals,only=list(vals)),["其他段别动"])
            return [four(gain),four(-gain)] if paired else [four(gain)]
        if bucket=="single":
            field,value,zh=r.choice([("gain",gain,"增益"),("q",q,"Q 值"),("freq",hz,"频点"),("type",r.randrange(3),"类型")])
            val=TYPE[value] if field=="type" else str(value)+{"freq":" 赫兹","gain":" 分贝","q":""}[field]
            name=base+field
            return [case(f"只把第 {band} 段的{zh}设为{val}，其他三项留住",plan([setop(name,value)],"只改点名的那一项"),dict(exact={name:value},only=[name]),[zh])]
        if r.randrange(2):
            return [case(r.choice(["有处共鸣凸起来，还没扫出频点，别猜","有一截特别刺，我说不出在哪个频率"]),plan(status="clarify",question="扫频时哪一段最突出来？"),dict(noWrite=True))]
        vals={base+"type":r.choice([1,2]),base+"freq":hz}
        return [case(f"要动一大片，给第 {band} 段换{TYPE[vals[base+'type']]}，转折点 {hz} 赫兹，增益先留着",plan([setop(k,v) for k,v in vals.items()],"设置架式滤波和转折点"),dict(exact=vals,only=list(vals)))]
    if pkg=="E":
        style=r.choice(STYLES)
        if bucket=="ambiguous":
            word=r.choice(["亲书",style,style,style])
            return [case(r.choice([f"给我来点{word}的感觉",f"我想试一下{word}音",f"想听着更像{word}，具体我也说不准"]),plan(status="clarify",question=f"你说的{word}，更在意厚薄、强弱还是音高？"),dict(style=word,noWrite=True),[word])]
        if bucket=="boundary":
            body=r.choice([f"我说{style}只接受真正降两个半音",f"要{style}，只能改变基频，其他都保留",f"我只是问{style}音能不能移调，不用改机器"])
            return [case(body,plan(status="unsupported",say="设备不能移调，保留当前设置"),dict(style=style,noWrite=True),[style])]
        keep=r.choice(["comp","high"]) if bucket=="protect" else "mic"
        k=r.choice(["warmth.more","warmth.less","clarity.more","compression.more"])
        if keep=="comp" and k=="compression.more": k="warmth.more"
        if bucket=="protect" and k=="compression.more": keep="eq"
        def styled(key,st,clause):
            lead=f"我说的{style}是想解决这个：{clause}"
            row=adjust([key],[lead],[keep],st)
            row["reference"]["style"]=style
            return row
        clause=select(r,split,k)
        first=styled(k,state,clause)
        if not paired: return [first]
        if keep=="eq":
            return [first,styled(k,{**state,"comp.Enable":1-state["comp.Enable"]},clause)]
        alt="warmth.less" if k!="warmth.less" else "warmth.more"
        return [first,styled(alt,state,select(r,split,alt))]
    if pkg=="F":
        if bucket=="single":
            val=r.randint(-45,-2); key=r.choice(["limit.Threshold","comp.Threshold"])
            what="限幅阈值" if key.startswith("limit") else "压缩阈值"
            return [case(f"只把{what}设成 {val} 分贝，开关保持",plan([setop(key,val)],"只预置点名阈值"),dict(exact={key:val},only=[key]))]
        if bucket=="confirm":
            name,field,zh=r.choice([("mute","mic.mute","麦克风静音"),("monitor","hp.OnOff","监听"),("signalMute","mic.sigMute","电平信号静音")])
            on=r.randrange(2); state[field]=1-on
            return [case(f"{'打开' if on else '关闭'}{zh}",plan([dict(kind="toggle",target=name,on=bool(on))],"等你确认后执行"),dict(confirm={field:on},noWrite=True))]
        if bucket=="undo":
            band=r.choice([3,4,5,6,7]); field=f"eq.band{band}.gain"
            before=state[field]; state[field]=before+1
            return [case(r.choice(["撤回刚才的调整","刚才那个改动退回去","把上一轮的操作撤了"]),plan([dict(kind="undo")],"撤销上一轮"),dict(undo={field:before},history={"before":{field:before},"after":{field:state[field]},"utterance":f"第 {band} 段增益设为 {state[field]} 分贝","plan":plan([setop(field,state[field])],"已设置增益")}))]
        if bucket in ("scene","tone"):
            kind=bucket
            value,zh=r.choice([("podcast","播客"),("game","游戏"),("sing","唱歌"),("quiet","安静房间")] if kind=="scene" else [("warm","温暖"),("bright","明亮"),("flat","原声"),("vocal","人声增强")])
            return [case(f"应用{zh}{'场景' if kind=='scene' else '音色'}预设",plan([dict(kind=kind,**{kind:value})],f"应用{zh}预设"),dict(preset=[kind,value]))]
        if bucket=="forbid": return symptom(["clarity.more"],["enc"],"clarity.less")
        topic,answer=r.choice([
            ("能做真正的移调吗","这台设备不支持移调"),("能直接换掉说话人的声线吗","设备可以调整音色，不能替换说话人"),
            ("Q 值管什么","峰值均衡里，Q 越高，影响的频带通常越窄"),
            ("改频点会怎样","频点决定这一段均衡主要处理的位置"),
            ("压缩阈值是什么","声音超过阈值时，压缩器开始抑制强弱差距"),
            ("讲话时的背景声和停顿杂音是同一种情况吗","开口时的持续背景声和停顿漏声要分别判断"),
            ("真要静音会直接写吗","切换麦克风静音需要确认"),("能先存阈值再开压缩吗","可以先预置阈值，再决定是否启用压缩"),
            ("温暖音色等于把音高调低吗","温暖主要涉及厚薄，不能代替移调"),
            ("改一个均衡段就得改其余段吗","可以只改指定段，其余段保留原值"),
        ])
        return [case(topic+"？我只是问问，先不改设备",plan(status="unsupported",say=answer),dict(noWrite=True),[topic])]
    raise ValueError((pkg,bucket))

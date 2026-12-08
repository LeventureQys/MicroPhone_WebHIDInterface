"""确定性中文解析器（Stage 3 / SubStage 3.2）。

把高频中文说法确定性映射成设计文档 §3.2 的 L1 dict：规则层不产出任何 dB/Hz 数值
（除用户在 `set` 里自己说的数）、不调用 LLM、只用标准库（re + json）。

匹配顺序是硬契约（SubStage_3.1 §10「实施回填」，有约束力）：

- `explainOnly` 优先于一切（"有回音"不是 EQ 问题，命中即 unsupported，不写参数）；
- `entries` 必须**按数组顺序取第一个命中**，不得改成最长匹配、不得按 target 排序：
  emit 刻意把"非主方向条目"排在前面，否则"闷一点"会被"闷"（muddiness.less）吞掉；
- `switches` / `scenes` / `tones` / `scenarios` 没有顺序约束，因此按"最长说法优先"
  取命中（否则 `取消静音` 会被同一列表里的 `静音` 抢先判成 mute=on）。
"""

from __future__ import annotations

import json
import logging
import math
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterable

if __package__:
    from .normalize import normalize as normalize_speech
else:
    from normalize import normalize as normalize_speech

LOGGER = logging.getLogger(__name__)

DEFAULT_TARGETS_PATH = "tools/voice/schema/targets.json"
DEFAULT_LEXICON_PATH = "tools/voice/lexicons/zh.json"
SELFTEST_ARTIFACT = "artifacts/voice/selftest-32.json"

_HERE = Path(__file__).resolve().parent
_REPO_ROOT = _HERE.parents[1]

# 中文数字 1..7：本层必须支持"第六段"这种说法（设计文档 §3.1.1 的频段寻址）。
_CN_DIGITS = {
    "一": 1,
    "二": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "1": 1,
    "2": 2,
    "3": 3,
    "4": 4,
    "5": 5,
    "6": 6,
    "7": 7,
}
_CN_BAND_TEXT = ("一", "二", "三", "四", "五", "六", "七")

# 词表里 field 分组的原始说法 -> L1 的 EqField
_FIELD_TOKENS = {
    "增益": "gain",
    "频率": "freq",
    "频点": "freq",
    "q值": "q",
    "q直": "q",
    "带宽": "q",
    "宽度": "q",
}
_FIELD_SAY = {"gain": "增益", "freq": "频率", "q": "Q值"}
_FIELD_UNIT = {"gain": "dB", "freq": "Hz", "q": ""}

# say 模板里用的口语名：13 维度取自 kb.ts 的 nameZh，唯 muddiness 用口语名「闷」，
# 以匹配任务书 §4.2 的样例 say（"把闷的地方收一收"）。
_TUNE_SAY_NAME = {
    "brightness": "明亮",
    "warmth": "温暖",
    "lowEnd": "低音",
    "muddiness": "闷",
    "clarity": "清晰",
    "sibilance": "齿音",
    "harshness": "毛刺",
    "noiseFloor": "底噪",
    "compression": "压缩",
    "loudness": "音量",
    "gate": "噪声门",
    "limiter": "防爆音",
    "rgbMode": "灯效",
}
_TOGGLE_SAY = {
    "noiseFloor": ("打开降噪", "关掉降噪"),
    "gate": ("打开噪声门", "关掉噪声门"),
    "limiter": ("打开防爆音", "关掉防爆音"),
    "compression": ("打开压缩", "关掉压缩"),
    "rgbMode": ("打开灯效", "关掉灯效"),
    "mute": ("麦克风静音", "取消麦克风静音"),
    "multiband": ("打开三分频动态", "关闭三分频动态"),
    "signalMute": ("开启电平信号静音", "取消电平信号静音"),
    "monitor": ("打开监听", "关掉监听"),
}
_SCENE_SAY = {
    "quiet": "安静房间",
    "game": "游戏",
    "podcast": "播客",
    "sing": "唱歌",
    "custom": "自定义",
}
_TONE_SAY = {
    "flat": "原声",
    "vocal": "人声增强",
    "warm": "温暖",
    "bright": "明亮",
    "custom": "自定义",
}

# preset（scene/tone/scenario）识别护栏：命中片段里有这些标记才算"在切预设"，
# 否则要求整句就是那条说法——避免"唱歌的时候声音很闷"被当成场景切换。
_PRESET_MARKERS = ("模式", "音色", "房间", "场景")
_LEAD_FILLERS = (
    "麻烦你",
    "麻烦",
    "帮我",
    "请",
    "我想要",
    "我要",
    "我想",
    "给我",
    "现在",
    "切换到",
    "切换成",
    "切到",
    "换到",
    "换成",
    "调到",
    "调成",
    "设置成",
    "把",
    "来",
    "用",
    "想",
)
_TAIL_NOISE = ("一点", "一些", "一下", "点儿", "点", "吧", "呢", "啊", "呀", "嘛", "哦", "的")
_LEAD_PUNCT = "，,。.、；;：:！!？?“”\"'「」『』（）()【】…—-~· \t\r\n"

# eq 动作的方向判定词：用户不会说 more/less，只给"压一点/提一点"这种动词。
# "宽/窄"按设计文档 §3.1.1 的口径（"这一段的 Q 太窄" -> direction more）。
_LESS_MARKERS = (
    "压",
    "削",
    "减",
    "降",
    "收",
    "砍",
    "沉",
    "低",
    "小",
    "少",
    "弱",
    "闷",
    "糊",
    "暗",
    "刺",
    "尖",
    "硬",
    "冷",
    "薄",
    "干",
    "紧",
    "宽",
    "往下",
    "向下",
    "往左",
)
_MORE_MARKERS = (
    "提",
    "抬",
    "加",
    "增",
    "高",
    "大",
    "多",
    "强",
    "亮",
    "暖",
    "厚",
    "清楚",
    "清晰",
    "通透",
    "响",
    "窄",
    "往上",
    "向上",
    "往右",
)

_NUM_RE = re.compile(r"-?\d+(?:\.\d+)?")
_HOLD_COMMAND = re.compile(r"(?:不要|不用|别)(?:再)?(?:调(?:整)?|改|开|关|切换|静音|撤销|撤消|确认|恢复|执行)")
_DEFER_COMMAND = re.compile(
    r"(?:先|暂时|这次|这轮)(?:不|别|不要|不用)(?:急着|急于)?(?:执行|修改|改|调|动|写|做)"
    r"|(?:等|待)(?:我|用户)(?:确认|想好)(?:一下|过|了|后)?再(?:动|执行|改|调整|调参)"
    r"|(?:保持|维持)(?:当前|原来|原有|现有)的?(?:设置|参数|状态)"
)
_CONSULT_ONLY = re.compile(
    r"(?:只(?:想|是|要)|仅(?:想|是)|纯粹想)(?:问|咨询|弄懂|了解|知道|听解释)|(?:仅供|只是|纯属)咨询"
)
_UNDECIDED_ADJUSTMENT = re.compile(
    r"(?:我|都|还)没(?:想好|决定|确定)|说不(?:出|准)(?:具体)?(?:要调|怎么调|哪里|哪块|是哪)"
    r"|(?:先|麻烦)问我(?:再说|一下|怎么选)?|(?:具体|到底)(?:要|该|是)?.{0,12}(?:说不准|不确定)"
    r"|先(?:问清|确认对象)|(?:我)?(?:也)?不(?:知道|确定)(?:到底)?是|我拿不准"
)
_SIMPLE_WARM_STYLE = re.compile(
    r"(?:把)?(?:(?:我的|这个|录下来的)?(?:声音|音色|人声|嗓音|麦声|麦克风(?:的声音)?))?"
    r"(?:(?:想要|帮我|给我|听起来|调(?:得|成)?|弄得|变得|再|更|稍微|略微|轻轻|微微)){0,4}"
    r"性感(?:一点点?|一些|一点儿|点儿|些|一丝)?(?:吧|啊|呢|吗)?"
)
_SOUND_LIGHT_METAPHOR = re.compile(
    r"(?:像|仿佛|好比)(?:是|打开了|开了|打了|照着|开着)?(?:一[盏把]|[一1]盏)?"
    r"(?:很|特别)?(?:冷白|暖白|白|黄|暖色|冷色|聚光|日光|霓虹)?灯(?:泡|光)?"
)
_EXCLUDED_COMMAND = re.compile(r"(?:麦克风|话筒|耳机|监听)(?:硬件)?(?:输入)?增益|gain\.(?:mic|hp)|恢复出厂|出厂设置|刷固件|升级固件|固件升级|进入dfu|(?:保存|删除|加载)(?:设备)?预设|(?:修改|设置)(?:设备地址|通讯参数|通信参数)", re.IGNORECASE)
_PITCH_SHIFT = re.compile(
    r"实时(?:变声|变调)|(?:开启|打开|用)(?:实时)?变声器"
    r"|(?:升|降|移)(?:高|低)?(?:到|了)?(?:[\d零一二两三四五六七八九十]+个?|半个)(?:半音|全音|[八8]度)"
    r"|(?:音高|基频)(?:真|真的)?(?:改|变|调)(?:成|到|为)|(?:开|要)(?:(?:一|1)?个)?(?:童声)?变声器"
)
_PLAYBACK_VOLUME = re.compile(
    r"(?:系统|电脑|笔记本|桌面电脑|手机)(?:的)?(?:扬声器|音箱)(?:的)?(?:播放|输出)?(?:音量|声音)"
    r"|(?:系统|电脑)(?:的)?(?:播放|输出)音量"
)
_QUIET_REQUEST = re.compile(r"(?:调|让它|变得?|帮我)?(?:清静|安静)(?:一?点(?:点|儿)?|一些|些|一丁点|1丁点)")
_DEEP_REQUEST = re.compile(r"(?:往下沉|往低沉里|低沉感|低沉(?:些|一?点(?:儿)?))")
_ROLE_STYLE = re.compile(r"大叔|叔系|邻家大哥|隔壁叔叔|姐姐|大姐|御姐|少年|主持人|叙述者|动画男主|反派|广播员")
_CONFIRM_STEP = re.compile(
    r"(?:先|请先)?(?:问我(?:是否)?确认|让(?:我)?确认)(?:了|以后|后)?(?:一下|再|先)?"
    r"|(?:等|待)(?:我)?(?:确认|点头)(?:了|以后|后)?再(?:执行|做|启用|打开(?=了|$))?"
    r"|(?:我)?确认(?:了|以后|后)再(?:做|执行|启用)?|这步要等我确认|动之前先让我确认"
)
_UNRELATED_COMMAND = re.compile(
    r"天气预报|天气(?:如何|怎么样)|(?:查|问|说下|告诉我).{0,6}(?:天气|时间|几点)"
    r"|现在几点|(?:放|播|播放|点|来)(?:一)?(?:首)?(?:歌|音乐)|讲(?:个|一个)?笑话"
    r"|(?:订|买)(?:一张)?(?:火车票|机票)|打开(?:网页|浏览器)|翻译(?:成|这|一下)|(?:加|记|写)到日历",
    re.IGNORECASE,
)
_CANCEL_CONFIRM = re.compile(r"(?:取消|算了|不用了|先不改|先不要|不确认|不同意|不行|先别改)(?:吧|了)?")
_RELATIVE_WITH_NUMBER = re.compile(r"(?:加|升|提|增|减|降|压|削)(?:高|低|大|小|多|少)?(?:了)?$")
_COMMAND_JOIN = re.compile(r"然后|接着|并且|顺便|另外再")
_PRESERVE = json.loads((_HERE / "contract/eq-preservation.json").read_text(encoding="utf-8"))
_SPECTRUM = f"(?:{_PRESERVE['low']}|{_PRESERVE['high']})"
_PRESERVED_EQ = re.compile(f"(?:{_PRESERVE['before']}){_SPECTRUM}|{_SPECTRUM}(?:{_PRESERVE['after']})")
_PROTECTED_MODULES = tuple(
    (key, re.compile(rf"(?:{_PRESERVE['before']})(?:{names})|(?:{names})(?:{_PRESERVE['after']})"))
    for key, names in _PRESERVE["modules"].items()
)
_HOLD_VOICE_LEVEL = re.compile(r"(?:别|不要|不用|不许)调(?:小|大)(?:麦里的?|说话的?)?人声")
_BASS_NOUN = rf"(?:重低音|{_PRESERVE['low']})(?:的?(?:量感|增益))?"
_BASS_DOWN = ("调低", "降低", "下调", "调小", "减弱", "往下调")
_BASS_VERB = "|".join((*_BASS_DOWN, "调高", "提高", "上调", "调大", "增强", "往上调"))
_BASS_CHANGE = re.compile(
    rf"{_BASS_NOUN}(?:再|稍微|轻轻|略微|给我|帮我)*(?P<after>{_BASS_VERB})"
    rf"|(?P<before>{_BASS_VERB})(?:一点点?|一些|点儿?|一下)?{_BASS_NOUN}"
)

# ---------------------------------------------------------------------------
# 三期：显式排除项、保留约束，以及"听感目标 → 模块"的方向语义
# ---------------------------------------------------------------------------
# 「别开降噪」「不要加压缩」「别动门控」是**保留约束**（约束这一轮不许动那个模块），
# 不是"整轮别执行"。它们必须在 _HOLD_COMMAND 之前被摘掉，否则复合请求会被整轮丢掉。
_EXCLUSION_MODULE = re.compile(
    r"(?:先|暂时)?(?:不要|不用|别|不)(?:再)?(?:开|加|动|改|调整|调|启用|打开|关)?(?:"
    r"环境降噪|降噪|噪声门|门控|压缩|限幅|防爆音|监听|静音|灯效|均衡器|均衡|eq"
    r")(?:了|吧|就行|就好|这个|这一项)?"
    r"|(?:降噪|噪声门|门控|压缩|限幅|防爆音|监听|静音|灯效|均衡)(?:先|暂时)?(?:不要|不用|别)(?:再)?(?:动|开|加|改|调)"
    r"(?:了|吧|就行|就好)?",
    re.I,
)
# 「声音本身已经够亮了」「亮度够了」——用户是在给**上界**，不是要更亮。
_PROTECT_ENOUGH = re.compile(
    r"(?:声音|音色|高音|高频|亮度)?(?:本身)?(?:已经|很|挺|够)?(?:够亮|够亮了|亮度够了|足够亮|亮够了)"
    r"|(?:高音|高频|亮度)(?:已经|就先)?(?:保持|别动|不要动|不动|维持)"
)
# 噪声语境：出现这些词时，「轻一点/小一点」修饰的是噪声源，不是总响度。
_NOISE_CONTEXT = re.compile(
    r"风扇|空调|机箱|净化器|排气扇|底噪|底声|环境声|盖字|背景噪|嗡嗡|呼呼|沙沙"
)
# 真实"过量"才减少的听感词（用于判断词表方向是否被误用）
_EXCESS_WORDS = re.compile(r"太闷|闷得|轰|刺耳|扎耳朵|糊住|浑浊|太亮|亮过头|太靠前|太突出|太顶")
# 程度词后紧跟"状态描述"时，它修饰的是症状而不是调整力度（见 `_strength`）。
_STATE_MODIFIER = re.compile(
    r"(?:很|特别|非常|太|超|稍微|略微|轻轻|微微|少许)(?:静|吵)"
)
# 修饰**房间**而不是声音的程度词：「房里很静」不代表要用力调。
_QUIET_CONTEXT = re.compile(r"(?:房间|房里|屋里|室内|环境)?(?:很|挺|特别|非常|比较)?(?:安静|静)")
# 「轻轻削掉」这类**程度词紧挨动作动词**的，档位就是 slight，不受句中别处 很/特别 影响。
_SLIGHT_BEFORE_ACTION = re.compile(
    r"(?:稍微|略微|轻轻|微微|少许|一小下|一丝)"
    r"(?=" + "|".join(sorted({*_LESS_MARKERS, *_MORE_MARKERS}, key=len, reverse=True)) + r")"
)


def preserves(text: str) -> dict[str, Any]:
    """从原话里抽出"这一轮不许动"的约束。

    只做**确定性**抽取：有明确模块名或频段的排除才算约束；泛指（"别乱动"）不算。
    """
    core = _normalize_text(text)
    out = {
        "brightness": bool(_PROTECT_ENOUGH.search(core) and re.search(r"亮", core)),
        "high": bool(re.search(r"(?:高音|高频|高区)(?:已经|就)?(?:保持|别动|不要动|不动|维持|别削|别削掉)", core)),
        "low": bool(re.search(r"(?:低音|低频|低区)(?:已经|就)?(?:保持|别动|不要动|不动|维持)", core)),
        "enc": bool(re.search(r"(?:别|不要|不用|不)(?:再)?(?:开|加|动|改)(?:环境降噪|降噪)", core)),
        "gate": bool(re.search(r"(?:别|不要|不用|不)(?:再)?(?:开|动|改|收)(?:噪声门|门控)", core)),
        "comp": bool(re.search(r"(?:别|不要|不用|不)(?:再)?(?:开|加|动|改)(?:压缩)", core)),
        "limiter": bool(re.search(r"(?:别|不要|不用|不)(?:再)?(?:开|动)(?:限幅|防爆音)", core)),
        "loudness": bool(re.search(r"(?:响度|音量)(?:没问题|够了|合适|保持|别动|不要动|不用调)", core)),
    }
    for key, pattern in _PROTECTED_MODULES:
        out[key] = out.get(key, False) or bool(pattern.search(core))
    out["loudness"] |= bool(_HOLD_VOICE_LEVEL.search(core))
    for side in ("low", "high"):
        out[side] |= any(re.search(_PRESERVE[side], match.group()) is not None for match in _PRESERVED_EQ.finditer(core))
    return out


# 与 preserves 冲突时用的**已验证等价方案**：不碰被保护频段，只动单点。
_EQUIVALENT = {
    ("warmth", "high"): lambda d, s: {"kind": "eq", "band": 3, "field": "gain", "direction": d, "strength": s},
    ("muddiness", "low"): lambda d, s: {"kind": "eq", "band": 4, "field": "gain", "direction": d, "strength": s},
    ("brightness", "high"): lambda d, s: {"kind": "eq", "band": 6, "field": "gain", "direction": d, "strength": s},
}
# 与 preserves 直接冲突、又没有等价方案的 target
_BLOCKED_BY = {
    "brightness": ("brightness",),
    "noiseFloor": ("enc",),
    "gate": ("gate",),
    "compression": ("comp",),
    "limiter": ("limiter",),
    "loudness": ("loudness",),
    "rgbMode": ("lights",),
    "lowEnd": ("low",),
}


def _filter_ops_by_preserves(plan: dict[str, Any] | None, pres: dict[str, Any]) -> dict[str, Any] | None:
    """按保留约束改写 / 删除动作；一个都不剩时返回"保持当前设置"。

    为什么要在规则层做：L1 没有"保护项"字段（契约不允许模型自己声明保护），
    所以"保护"只能体现成**不产生那条动作**，并在话术里说清。
    """
    if not plan or plan.get("status") != "ok":
        return plan
    ops = list(plan.get("ops") or [])
    kept: list[dict[str, Any]] = []
    notes: list[str] = []
    changed = False
    for op in ops:
        target = op.get("target")
        blocked = [key for key in _BLOCKED_BY.get(str(target), ()) if pres.get(key)]
        if blocked:
            notes.append(f"保留{blocked[0]}")
            changed = True
            continue
        if target in ("warmth", "muddiness", "brightness"):
            hit = next((k for k in ("high", "low") if pres.get(k)), None)
            if hit == "high" and op.get("target") == "brightness":
                notes.append("保留高频")
                changed = True
                continue
            equiv = _EQUIVALENT.get((str(target), str(hit)))
            if equiv is not None:
                kept.append(equiv(op.get("direction", "more"), op.get("strength", "slight")))
                notes.append(f"改走单点以避免动到{hit}")
                changed = True
                continue
        if op.get("kind") == "scene" and pres.get("enc"):
            # 场景整包会连带改 ENC，保护 ENC 时不能整包写
            notes.append("保留降噪，不用整包场景")
            changed = True
            continue
        kept.append(op)
    if not kept:
        return _unsupported("好，按你的要求保持")
    if not changed and len(kept) == len(ops):
        return plan
    out = dict(plan)
    out["ops"] = kept
    return out
_TONE_PREFIX = (
    r"(?>请你|请|能不能|可不可以|可以|麻烦你|麻烦|你帮我|帮忙|帮我|给我|我的|我|"
    r"想要|想|让[你它他]?|希望|把|给|这段|这条|这次|这个|的|"
    r"麦克风|人声|旁白|独白|配音|声音|嗓音|音色|口播|听起来|听着|现在|只|再|更|"
    r"往|调[成的得]?|变得?|弄[得成]?|来|做[得成]?|稍微|轻轻|略微|微微|有些|非常|特别|明显|大幅)*"
)
_DEGREE_END = r"(?:一?点(?:点|儿)?|一些|些|一丝|一丁点|1丁点)?(?:的音色|的感觉)?(?:可以吗|行吗|好吗|吧|啊|吗|呢)?"
_CLEAR_GOAL = re.compile(_TONE_PREFIX + r"(?:清澈|清透|清晰|清楚)" + _DEGREE_END)
_DARK_GOAL = re.compile(_TONE_PREFIX + r"(?:阴沉|暗沉|变暗|调暗|压暗|暗)" + _DEGREE_END)
_EXCESS_BRIGHT = re.compile(_TONE_PREFIX + r"(?:亮过头|太亮|过于亮|亮过了头)(?:了)?")
_EXCESS_DARK = re.compile(_TONE_PREFIX + r"(?:太|过于|有点|过分)(?:阴沉|暗沉|暗)(?:了)?")
_NEGATED_DARK = re.compile(r"(?:我|声音|音色|人声)*(?:不要|别|不想|不用)(?:把(?:我的)?(?:声音|音色|人声))?"
                          r"(?:再|更|变得?|调得?|弄得?)*(?:阴沉|暗沉|暗)(?:了)?")
_BRIGHT_GOAL = re.compile(_TONE_PREFIX + r"(?:提亮|亮|添一点亮度|增加一点亮度)" + _DEGREE_END)
_HIGH_CUT = re.compile(_TONE_PREFIX + r"(?:高频|高音|亮度)(?:轻轻|稍微|略微)?(?:收|降|削)(?:低|掉)?" + _DEGREE_END)
_OTHER_TONE_GOAL = re.compile(_TONE_PREFIX + r"(?P<quality>厚实|厚|暖|闷)" + _DEGREE_END)
_DYNAMIC_LEVEL_WORDS = re.compile(r"(?:轻声|小声)(?:和|跟|与)大声|大声(?:和|跟|与)(?:轻声|小声)|(?:音量|响度)(?:落差|差|起伏|拉近|拉齐)")
_WHITESPACE_RE = re.compile(r"\s+")
_ZERO_WIDTH_RE = re.compile("[\u200b-\u200f\u2060\ufeff]")
# ASR 会插的句中标点；点号单独处理（数字里的小数点要留），见 _strip_inline_punct。
_INLINE_PUNCT = "，,、；;：:！!？?。."
_HZ_FILTER_SAY = "那是滤波器，不是均衡段"


# ---------------------------------------------------------------------------
# 路径解析
# ---------------------------------------------------------------------------


def _resolve(path: str | Path, default_literal: str, module_relative: str) -> Path:
    """默认相对路径按模块位置解析，显式传入的路径原样使用。

    这样 `--selftest` 在任何工作目录下都能跑，而单测传一个不存在的路径时仍然
    拿到 `FileNotFoundError`（不会被默默替换成仓库里那份真词表）。
    """

    if str(path) == default_literal:
        candidate = _HERE / module_relative
        if candidate.exists():
            return candidate
        return Path(path)
    return Path(path)


# ---------------------------------------------------------------------------
# 词表（lexicons/zh.json，3.1 生成物，只读）
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _Rule:
    """一条说法：原始 pattern + 整串正则 + 逐别名正则 + 载荷。"""

    pattern: str
    regex: re.Pattern[str]
    aliases: tuple[re.Pattern[str], ...]
    payload: dict[str, Any]


@dataclass(frozen=True)
class Lexicon:
    path: str
    raw: dict[str, Any]
    slight_words: tuple[str, ...]
    strong_words: tuple[str, ...]
    entries: tuple[_Rule, ...]
    switches: tuple[_Rule, ...]
    scenes: tuple[_Rule, ...]
    scenarios: tuple[_Rule, ...]
    tones: tuple[_Rule, ...]
    explain_only: tuple[_Rule, ...]
    undo: re.Pattern[str]
    confirm: re.Pattern[str]
    band_param: re.Pattern[str]
    hz_param: re.Pattern[str]


@dataclass(frozen=True)
class BandSpec:
    band: int
    center_hz: float
    kind: str


@dataclass(frozen=True)
class ScenarioSpec:
    id: str
    name_zh: str
    aliases: tuple[str, ...]
    base_scene: str


@dataclass(frozen=True)
class TargetsDoc:
    """`schema/targets.json` 的只读视图（3.1 生成物）。"""

    tune: tuple[str, ...]
    toggle: tuple[str, ...]
    strengths: tuple[str, ...]
    directions: tuple[str, ...]
    scenes: tuple[str, ...]
    tones: tuple[str, ...]
    param_ids: frozenset[str]
    aliases: dict[str, tuple[str, ...]]
    wake_prefixes: tuple[str, ...]
    bands: tuple[BandSpec, ...]
    explain: dict[str, str]
    scenarios: tuple[ScenarioSpec, ...]
    param_specs: dict = field(default_factory=dict)


_LEXICON_GROUPS = (
    ("entries", ("target", "direction")),
    ("switches", ("target", "on")),
    ("scenes", ("scene",)),
    ("scenarios", ("scenario",)),
    ("tones", ("tone",)),
    ("explainOnly", ("id",)),
)


def _split_alternation(pattern: str) -> tuple[str, ...]:
    # 词表里的 pattern 是 kb 的别名用 '|' 拼成的纯 alternation；逐别名编译是因为
    # 整串正则按"左优先"匹配，会把 "原声模式" 截成 "原声"，丢掉了 preset 判定要用的标记。
    return tuple(part for part in pattern.split("|") if part)


def _compile_rule(pattern: Any, payload: dict[str, Any], where: str) -> _Rule:
    if not isinstance(pattern, str) or not pattern:
        raise ValueError(f"{where} 缺少 pattern 或不是字符串：{pattern!r}")
    try:
        regex = re.compile(pattern, re.IGNORECASE)
    except re.error as exc:
        raise ValueError(f"{where} 的正则不合法：{pattern!r}（{exc}）") from exc
    aliases: list[re.Pattern[str]] = []
    for part in _split_alternation(pattern):
        try:
            aliases.append(re.compile(part, re.IGNORECASE))
        except re.error:
            continue
    if not aliases:
        aliases.append(regex)
    return _Rule(pattern=pattern, regex=regex, aliases=tuple(aliases), payload=payload)


def _as_rules(raw: dict[str, Any], key: str, required: Iterable[str]) -> tuple[_Rule, ...]:
    items = raw.get(key)
    if not isinstance(items, list):
        raise ValueError(f"词表字段 {key} 必须是数组")
    rules: list[_Rule] = []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise ValueError(f"词表 {key}[{index}] 必须是对象")
        for field in required:
            if field not in item:
                raise ValueError(f"词表 {key}[{index}] 缺少字段 {field}")
        payload = {k: v for k, v in item.items() if k != "pattern"}
        if key == "entries" and payload.get("direction") not in ("more", "less"):
            raise ValueError(f"词表 entries[{index}].direction 非法：{payload.get('direction')!r}")
        if key == "switches" and not isinstance(payload.get("on"), bool):
            raise ValueError(f"词表 switches[{index}].on 非法：{payload.get('on')!r}")
        rules.append(_compile_rule(item.get("pattern"), payload, f"{key}[{index}]"))
    return tuple(rules)


def load_lexicon(path: str = DEFAULT_LEXICON_PATH) -> Lexicon:
    """读 `lexicons/zh.json`。

    缺失 → `FileNotFoundError`；JSON 非法或结构不合契约 → `ValueError`（不吞，见任务书 §5）。
    """

    resolved = _resolve(path, DEFAULT_LEXICON_PATH, "lexicons/zh.json")
    return _load_lexicon_cached(str(resolved))


@lru_cache(maxsize=8)
def _load_lexicon_cached(resolved: str) -> Lexicon:
    raw = json.loads(Path(resolved).read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"词表 {resolved} 顶层必须是对象")
    for key in (
        "strengthWords",
        "entries",
        "switches",
        "scenes",
        "scenarios",
        "tones",
        "explainOnly",
        "undo",
        "confirm",
        "bandParam",
        "hzParam",
    ):
        if key not in raw:
            raise ValueError(f"词表 {resolved} 缺少字段 {key}")
    words = raw["strengthWords"]
    if not isinstance(words, dict):
        raise ValueError("词表 strengthWords 必须是对象")
    slight = tuple(str(w) for w in words.get("slight") or ())
    strong = tuple(str(w) for w in words.get("strong") or ())
    groups = {key: _as_rules(raw, key, required) for key, required in _LEXICON_GROUPS}
    try:
        undo = re.compile(str(raw["undo"]))
        confirm = re.compile(str(raw["confirm"]))
        band_param = re.compile(str(raw["bandParam"]))
        hz_param = re.compile(str(raw["hzParam"]), re.IGNORECASE)
    except re.error as exc:
        raise ValueError(f"词表 {resolved} 的控制/寻址正则不合法：{exc}") from exc
    return Lexicon(
        path=resolved,
        raw=raw,
        slight_words=slight,
        strong_words=strong,
        entries=groups["entries"],
        switches=groups["switches"],
        scenes=groups["scenes"],
        scenarios=groups["scenarios"],
        tones=groups["tones"],
        explain_only=groups["explainOnly"],
        undo=undo,
        confirm=confirm,
        band_param=band_param,
        hz_param=hz_param,
    )


# ---------------------------------------------------------------------------
# targets.json（3.1 生成物，只读）
# ---------------------------------------------------------------------------


def load_targets(path: str = DEFAULT_TARGETS_PATH) -> TargetsDoc:
    resolved = _resolve(path, DEFAULT_TARGETS_PATH, "schema/targets.json")
    return _load_targets_cached(str(resolved))


@lru_cache(maxsize=8)
def _load_targets_cached(resolved: str) -> TargetsDoc:
    raw = json.loads(Path(resolved).read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"{resolved} 顶层必须是对象")
    for key in ("tuneTargets", "toggleTargets", "strengths", "directions", "paramIds", "bands"):
        if key not in raw:
            raise ValueError(f"{resolved} 缺少字段 {key}")
    doc = TargetsDoc(
        tune=tuple(str(v) for v in raw["tuneTargets"]),
        toggle=tuple(str(v) for v in raw["toggleTargets"]),
        strengths=tuple(str(v) for v in raw.get("strengths") or ("slight", "medium", "strong")),
        directions=tuple(str(v) for v in raw.get("directions") or ("more", "less")),
        scenes=tuple(str(v) for v in raw.get("scenes") or ()),
        tones=tuple(str(v) for v in raw.get("tones") or ()),
        param_specs=raw.get("paramSpecs", {}),
        param_ids=frozenset(str(v) for v in raw["paramIds"]),
        aliases={str(k): tuple(str(v) for v in vals) for k, vals in (raw.get("aliases") or {}).items()},
        wake_prefixes=tuple(str(v) for v in raw.get("wakePrefixes") or ()),
        bands=tuple(
            BandSpec(int(b["band"]), float(b["centerHz"]), str(b["kind"]))
            for b in raw["bands"]
            if isinstance(b, dict) and "band" in b
        ),
        explain={
            str(e["id"]): str(e.get("explain", ""))
            for e in (raw.get("explainOnly") or [])
            if isinstance(e, dict) and "id" in e
        },
        scenarios=tuple(
            ScenarioSpec(
                id=str(s.get("id")),
                name_zh=str(s.get("nameZh", s.get("id"))),
                aliases=tuple(str(v) for v in (s.get("aliases") or ())),
                base_scene=str(s.get("baseScene", "")),
            )
            for s in (raw.get("scenarios") or [])
            if isinstance(s, dict) and s.get("id")
        ),
    )
    _warn_lexicon_gaps(doc)
    return doc


def missing_lexicon_targets(doc: TargetsDoc, lexicon: Lexicon) -> tuple[str, ...]:
    """哪些 target 在词表里一条说法都没有（允许词表滞后，只 warn 不抛）。"""

    covered = {rule.payload.get("target") for rule in lexicon.entries}
    covered |= {rule.payload.get("target") for rule in lexicon.switches}
    wanted = list(doc.tune) + [t for t in doc.toggle if t not in doc.tune]
    return tuple(target for target in wanted if target not in covered)


def _warn_lexicon_gaps(doc: TargetsDoc) -> None:
    try:
        lexicon = load_lexicon()
    except (OSError, ValueError) as exc:
        LOGGER.warning("词表不可用，跳过 target 覆盖检查：%s", exc)
        return
    for target in missing_lexicon_targets(doc, lexicon):
        LOGGER.warning("targets.json 的 target %r 在词表里没有说法（允许词表滞后）", target)


# ---------------------------------------------------------------------------
# 文本与匹配工具
# ---------------------------------------------------------------------------


def _strip_inline_punct(text: str) -> str:
    """删句中标点，只保留数字里的小数点。

    ASR 会在词中间插逗号：`第六段增益提高三分贝` 出来是 `第六段，增益提高3dB`，而
    `bandParam` 的 `第X段(增益|频率|q值|带宽)?` 里没有标点的位置，不清掉整句就会失配、
    掉到 LLM 兜底，把一个完全标准的显式数值指令丢掉。`normalize.py` 按契约只去句末标点，
    所以句中清洗由这一层收口。只删"两侧不都是数字"的点号，`3.5` 的小数点必须保住。
    """

    if not any(ch in _INLINE_PUNCT for ch in text):
        return text
    out: list[str] = []
    last = len(text) - 1
    for index, ch in enumerate(text):
        if ch not in _INLINE_PUNCT:
            out.append(ch)
            continue
        if ch == ".":
            before = text[index - 1] if index > 0 else ""
            after = text[index + 1] if index < last else ""
            if before.isdigit() and after.isdigit():
                out.append(ch)
    return "".join(out)


def _normalize_text(text: Any) -> str:
    """NFKC -> 去零宽 -> 去空白 -> 去句中标点 -> 去首尾标点。幂等。"""

    if not isinstance(text, str):
        return ""
    normalized = unicodedata.normalize("NFKC", text)
    normalized = _ZERO_WIDTH_RE.sub("", normalized)
    normalized = _WHITESPACE_RE.sub("", normalized)
    normalized = re.sub(r"(?<=\d):(?=\d)", "比", normalized)
    normalized = _strip_inline_punct(normalized)
    return normalized.strip(_LEAD_PUNCT)


def _strip_wake(text: str, prefixes: Iterable[str]) -> str:
    stripped = text.lstrip(_LEAD_PUNCT)
    for prefix in sorted((p for p in prefixes if p), key=len, reverse=True):
        if stripped.startswith(prefix):
            stripped = stripped[len(prefix) :].lstrip(_LEAD_PUNCT)
            break
    return stripped


def _first_match(core: str, rules: Iterable[_Rule]) -> _Rule | None:
    """按数组顺序取第一个命中（entries 的硬契约）。"""

    for rule in rules:
        if rule.regex.search(core):
            return rule
    return None


def _best_alias(core: str, rules: Iterable[_Rule]) -> tuple[_Rule, str] | None:
    """最长说法优先，长度相同取数组靠前的（switches/scenes/tones/scenarios 用）。"""

    best: tuple[int, int, _Rule, str] | None = None
    for index, rule in enumerate(rules):
        for alias in rule.aliases:
            match = alias.search(core)
            if not match:
                continue
            text = match.group(0)
            candidate = (len(text), -index, rule, text)
            if best is None or (candidate[0], candidate[1]) > (best[0], best[1]):
                best = candidate
    if best is None:
        return None
    return best[2], best[3]


def _skeleton(core: str) -> str:
    text = core
    changed = True
    while changed:
        changed = False
        for filler in _LEAD_FILLERS:
            if text.startswith(filler) and len(text) > len(filler):
                text = text[len(filler) :]
                changed = True
                break
    for particle in _TAIL_NOISE:
        if text.endswith(particle) and len(text) > len(particle):
            text = text[: -len(particle)]
            break
    return text


def _leftover_is_noise(core: str, alias: str) -> bool:
    index = core.find(alias)
    if index < 0:
        return False
    rest = core[:index] + core[index + len(alias) :]
    while rest:
        for noise in _TAIL_NOISE:
            if rest.startswith(noise):
                rest = rest[len(noise) :]
                break
        else:
            return False
    return True


def _preset_allowed(core: str, alias: str, skeleton: str) -> bool:
    if any(marker in alias for marker in _PRESET_MARKERS):
        return True
    if skeleton == alias:
        return True
    return _leftover_is_noise(core, alias)


def _strength(core: str, lexicon: Lexicon) -> str:
    # 三期：程度词的归属要分清——
    #   「房里很静」里的 很 修饰房间，「声音非常闷」里的 非常 修饰症状（都算 strong 的旧口径会误判前者）；
    #   「轻轻削掉」里的 轻轻 紧挨动作动词，档位就是 slight，不能被句中别处的 特别 抢走。
    probe = _QUIET_CONTEXT.sub("", core)
    if _SLIGHT_BEFORE_ACTION.search(probe):
        return "slight"
    if any(word and word in probe for word in lexicon.strong_words):
        return "strong"
    # "有点儿" 与 "有点" 是同一档口语；词表只收了前者，样例 "声音有点闷" 要求 slight。
    if any(word and word in probe for word in lexicon.slight_words) or "有点" in probe:
        return "slight"
    return "medium"


def _direction(core: str) -> str:
    # 字段名不是方向词，例如「增益」里的「增」不能判成提高。
    probe = re.sub(r"增益|带宽|宽度", "", core)
    if any(word in probe for word in _LESS_MARKERS):
        return "less"
    if any(word in probe for word in _MORE_MARKERS):
        return "more"
    # 用户点名频段通常是想压掉某个问题，没给动词时按 less 处理（口径写在报告里）。
    return "less"


def _numbers(text: str) -> list[tuple[int, int, float]]:
    out: list[tuple[int, int, float]] = []
    for match in _NUM_RE.finditer(text):
        try:
            out.append((match.start(), match.end(), float(match.group(0))))
        except ValueError:  # 理论上不会发生，防御性收口
            continue
    return out


def _grounded(text: str, value: float) -> bool:
    return any(abs(candidate - value) < 1e-9 for _, _, candidate in _numbers(text))


def _fmt_number(value: float) -> int | float:
    if float(value).is_integer():
        return int(value)
    return value


def _band_number(token: str | None) -> int | None:
    if not token:
        return None
    token = token.strip().lower()
    return _CN_DIGITS.get(token)


def _field_of(token: str | None) -> str | None:
    if not token:
        return None
    return _FIELD_TOKENS.get(token.strip().lower())


def _field_in_window(core: str, start: int, width: int = 10) -> str | None:
    window = core[start : start + width].lower()
    best: tuple[int, str] | None = None
    for token, field in _FIELD_TOKENS.items():
        pos = window.find(token)
        if pos >= 0 and (best is None or pos < best[0]):
            best = (pos, field)
    # "第4段Q太窄"：Q 单独出现时也是一段字段名，按在窗口中最先出现的位置裁决。
    q_pos = window.find("q")
    if q_pos >= 0 and (best is None or q_pos < best[0]):
        best = (q_pos, "q")
    return best[1] if best is not None else None


def _field_in_text(core: str) -> str:
    lowered = core.lower()
    if "q值" in lowered or "带宽" in lowered or "宽度" in lowered or "q" in lowered:
        return "q"
    if "频率" in core or "频点" in core:
        return "freq"
    return "gain"


def _nearest_band(hz: float, bands: tuple[BandSpec, ...]) -> BandSpec | None:
    if hz <= 0 or not bands:
        return None
    target = math.log(hz)
    return min(bands, key=lambda band: abs(math.log(band.center_hz) - target))


def _ok(ops: list[dict[str, Any]], say: str) -> dict[str, Any]:
    return {"v": 1, "status": "ok", "say": say, "confidence": 1, "ops": ops}


def _unsupported(say: str) -> dict[str, Any]:
    return {"v": 1, "status": "unsupported", "ops": [], "say": say, "confidence": 1}


def clarify(question: str) -> dict[str, Any]:
    return {"v": 1, "status": "clarify", "ops": [], "question": question, "say": "", "confidence": 0.5}


def _strip_preserves(core: str) -> str:
    core = _PROTECT_ENOUGH.sub("", _PRESERVED_EQ.sub("", core))
    for _, pattern in _PROTECTED_MODULES:
        core = pattern.sub("", core)
    core = _HOLD_VOICE_LEVEL.sub("", core)
    core = re.sub(
        r"(?:三个?区的?|各区的?|其他|其它|现有|原来)?(?:的)?(?:参数|数值|设置)(?:都|全部|先)?(?:别|不要|不用|不许)(?:再)?(?:改|动|变)"
        r"|(?:三个?区的?|各区的?|其他|其它|现有|原来)?(?:的)?(?:参数|数值)(?:都|全部|先)?(?:保留|保持|照旧)",
        "",
        core,
    )
    return _EXCLUSION_MODULE.sub("", core)


def preflight(text: str, *, targets: TargetsDoc) -> dict[str, Any] | None:
    """先处理授权与意图边界，再匹配词表里的音色关键词。"""
    core = _strip_wake(_normalize_text(text), targets.wake_prefixes)
    if re.search(r"gain(?:mic|hp)", core, re.I):
        return _unsupported("此增益需在设备上调节")
    # 仅从授权检查里拿掉有明确宾语的保护语；句中独立的「先别执行」仍然优先。
    actionable = _strip_preserves(core)
    # 三期：显式排除项与"已经够 X"是**保留约束**，不是"整轮别执行"。
    # 不先摘掉它们，「别开降噪，人声再靠前点」会被 _HOLD_COMMAND 判成 unsupported，
    # 把一句完全可执行的复合请求整轮丢掉（DEMO-1 的规则抢答）。
    actionable = actionable.strip("，,。、；;！!？? ")
    negated = _NEGATED_DARK.match(actionable)
    if negated and _BRIGHT_GOAL.fullmatch(actionable[negated.end():]):
        actionable = actionable[negated.end():]
    # 摘完之后若真的什么都不剩，才按"保持当前设置"处理。
    if not actionable:
        return _unsupported("好，保持当前设置")
    if _CONSULT_ONLY.search(core) or re.search(r"先(?:说|讲|回答).{0,10}(?:别|不要)(?:动|改|切)|(?:有什么效果|有什么变化|有什么不同).{0,10}(?:别|不要)(?:动|改|切)", core):
        return _unsupported("收到，先保留当前设置")
    if _PLAYBACK_VOLUME.search(core):
        return _unsupported("我只能调整麦克风，不能调整扬声器音量")
    if _PITCH_SHIFT.search(core) and not re.search(
        r"(?:不要|不用|别|别给我|别帮我|别让我)(?:用|开|加|开启)?(?:实时)?变声器", core
    ):
        return _unsupported("麦克风效果器不支持实时改变音高")
    if re.search(r"(?:灯光|灯效|灯的亮度|灯带|灯泡)(?:的亮度)?(?:稍微|再|给我)?(?:调|变|弄)?(?:暗|亮)(?:点|一些|一点)", core):
        return _unsupported("设备灯效支持开关和模式，不能调节亮度")
    if re.search(r"(?:添加|加|做|来|想要|模拟|开启|打开|调出|叠).{0,18}混响", core) and not re.search(
        r"(?:不需要|不用|不要|不想|别)(?:再)?(?:加|做|开|要)?.{0,8}混响", core
    ):
        return _unsupported("当前麦克风效果器不支持添加混响")
    if _EXCLUDED_COMMAND.search(core) or _UNRELATED_COMMAND.search(core):
        return _unsupported("我只支持调整麦克风音色和效果")
    if re.search(r"第(?:0|[89]|[1-9]\d+)段", re.sub(r"\s+", "", text)):
        return clarify("设备只有七段均衡，请指定第1到第7段")
    confirmed_text = _CONFIRM_STEP.sub("", actionable)
    if confirmed_text != actionable:
        switch = _parse_explicit_switch(confirmed_text, _CONFIRM_CONTROLS)
        if switch is not None:
            return switch
        return _unsupported("好，保持当前设置")
    if (_CANCEL_CONFIRM.fullmatch(core)
            or (not conditional_request(core) and (_DEFER_COMMAND.search(actionable) or _HOLD_COMMAND.search(actionable)))
            or re.search(r"保持原样|维持原样|现有参数别改|先原样保留|现有的状态", actionable)):
        return _unsupported("好，保持当前设置")
    if _UNDECIDED_ADJUSTMENT.search(core):
        if _ROLE_STYLE.search(core):
            return clarify("想要更厚、更亮，还是更稳？")
        if re.search(r"扬声器|音箱", core) and re.search(r"麦|人声", core):
            return clarify("是扬声器播放，还是麦克风输入？")
        if re.search(r"背景|底噪", core) and re.search(r"亮度|高频", core):
            return clarify("要收高频，还是减少背景噪声？")
        if re.search(r"背景|底噪|太吵", core):
            return clarify("是背景噪声大，还是人声太响？")
        if "亮" in core and re.search(r"暗|阴沉", core):
            return clarify("你希望变亮、变暗，还是保持？")
        if re.search(r"低音|低频", core) and re.search(r"加|增|高|大|多", core) and re.search(r"减|降|低|小|少", core):
            return clarify("你希望增加低音、减少低音，还是保持？")
        if "场景" in core:
            return clarify("你想切换到哪个场景？")
        if "音色" in core and ("还是" in core or "挑" in core or "选" in core):
            return clarify("你想切换到哪个音色？")
        return clarify("想调音色、音量，还是其他听感？")
    if _QUIET_REQUEST.search(actionable) and not re.search(r"降噪|底噪|底声|风扇|空调|背景声|人声音量|响度", actionable):
        return clarify("是背景噪声大，还是人声太响？")
    if _DEEP_REQUEST.search(actionable) and not re.search(r"低频|低音|高频|高音|厚度|暖度", actionable):
        return clarify("想增加厚度，还是收一点高频？")
    if actionable != core and re.fullmatch(r"(?:请|就行|就好|吧|先|把|的)*|[^，。；]{1,12}(?:先留着|先保留)", actionable):
        return _unsupported("好，保留当前设置")
    return None


def mentions_preset(text: str, *, targets: TargetsDoc) -> bool:
    core = _strip_wake(_normalize_text(text), targets.wake_prefixes)
    lexicon = load_lexicon()
    return any(marker in core for marker in _PRESET_MARKERS) or any(
        _first_match(core, rules) is not None
        for rules in (lexicon.scenes, lexicon.scenarios, lexicon.tones)
    )


def mentions_lighting(text: str) -> bool:
    core = _SOUND_LIGHT_METAPHOR.sub("", _normalize_text(text))
    return "灯" in core or any(word in core for word in ("换个颜色", "颜色切换", "改颜色"))


_SWITCH_BRANCH = re.compile(r"没开|没有开|没启用|关着|关的|否则|开没开")
_CONDITIONAL_MODULES = {
    "降噪": ("enc.OnOff", "noiseFloor", "less"), "压缩": ("comp.Enable", "compression", "more"),
    "限幅": ("limit.Enable", "limiter", "more"), "噪声门": ("noisegate.Enable", "gate", "more"),
}


def conditional_request(text: str) -> bool:
    if re.search(r"(?:本来|原本|已经)就是", text) and not re.search(r"开着|否则|开没开", text):
        return False
    return bool(_SWITCH_BRANCH.search(text) and re.search(r"就|才|只|否则|先开", text))


def switch_branch(text: str, params: dict):
    """独立核对「关着只开，开着稍加强」的两个分支。其它条件先追问。"""
    text = text.replace("1丁点", "一丁点").replace("1丝", "一丝")
    modules = [(name, spec) for name, spec in _CONDITIONAL_MODULES.items() if name in text]
    disabled = r"(?:没开|没有开|没启用|关着|关的|否则)(?:的话)?(?:就|才|只|需要|先)*(?:打开|启用|启动|开)"
    enabled = r"(?:开着|开了|已经启用|已经打开|正在工作)(?:的话)?(?:就|才|再|稍微|微微|多|轻轻|略微)*(?:加强|加一)"
    if (len(modules) != 1 or not re.search(disabled, text) or not re.search(enabled, text)
            or re.search(r"减|弱|降低|关闭|别|无需|只问|大幅|大力|\d", text)):
        return clarify("请分开说明开关和调节要求"), {}
    name, (key, target, direction) = modules[0]
    if params.get(key) not in (0, 1):
        return clarify("请先同步当前模块的开关"), {}
    if not params[key]:
        return _ok([{"kind": "toggle", "target": target, "on": True}], "先打开" + name), {key: 0}
    return _ok([{"kind": "tune", "target": target, "direction": direction, "strength": "slight"}],
               "稍微加强" + name), {key: 1}


# ---------------------------------------------------------------------------
# 解析主体
# ---------------------------------------------------------------------------


def _parse_inner(
    text: str,
    *,
    targets: TargetsDoc,
    lexicon_path: str = DEFAULT_LEXICON_PATH,
    conservative: bool = False,
) -> dict[str, Any] | None:
    """命中返回 L1 dict；未命中返回 None。

    词表/词表路径错误会抛（配置问题）；任何"句子看不懂"的情形都只返回 None。
    """

    lexicon = load_lexicon(lexicon_path)
    core = _strip_wake(_normalize_text(text), targets.wake_prefixes)
    if not core:
        return None

    if conditional_request(text):
        return None

    # 优先级 0：explainOnly —— "有回音"不是 EQ 问题，命中就不许写参数。
    explain_hit = _first_match(core, lexicon.explain_only)
    if explain_hit is not None and not (conservative and re.search(r"(?:明确|只)?(?:打开|增强|加强|调高|稍微开重).{0,4}降噪|降噪(?:稍微|略微|再)?(?:开重|加强)", core)):
        identity = str(explain_hit.payload.get("id", ""))
        return _unsupported(targets.explain.get(identity, "这个问题不适合用调音解决"))

    recipes = _recipe_phrases()
    recipe = recipes.get(core.casefold())
    if recipe is not None:
        return _ok([{"kind": "recipe", "recipe": recipe["id"]}], f"采用{recipe['name']}设置")
    # 组合调音请求交给训练后的模型，避免只执行句中第一个熟悉的听感。
    if re.search(r"配方|配一?套|[一1]套|起步|同时处理|配[一下个组]|用.{0,8}(?:动态|三分频|3分频).{0,8}(?:处理|收|抑制|压)", core):
        # 放宽门控以保留句尾和收紧门控以隔绝键盘声方向相反。
        if re.search(r"门控|噪声门|被门", core) and re.search(r"尾音|句尾|尾字|最后.{0,4}字", core):
            if re.search(r"键盘|打字|敲键", core):
                return clarify("先保留尾音还是先收键盘声？")
            if re.search(r"保住|保留|吃掉|切掉|切没|被切|吞掉|掐断", core) and not re.search(
                r"不要保留|不想保留|切掉(?:句尾|尾音)|(?:压缩|限幅|降噪|齿音|分频|均衡)|(?:设为|调到)", core
            ):
                return _ok([{"kind": "recipe", "recipe": "quietTail"}], "采用轻声留尾设置")
        return None

    if _PRESERVED_EQ.search(core):
        core = _PRESERVED_EQ.sub("", core)
        if not core:
            return _unsupported("好，保留当前频段设置")
    clauses = [part for part in _COMMAND_JOIN.split(core) if part]
    if not clauses:
        return _unsupported("好，保持当前设置")
    if len(clauses) == 1:
        return _parse_clause(core, lexicon, targets, conservative=conservative)
    ops = []
    for clause in clauses:
        part = _parse_clause(clause, lexicon, targets, conservative=conservative)
        if part is None:
            if conservative:
                return None
            return clarify("没听清其中一项，请分开说")
        if part["status"] != "ok":
            return part
        ops.extend(part["ops"])
    if len(ops) > 4:
        return clarify("一次最多调整四项，请分开说")
    return _ok(ops, "按你说的调整麦克风")


def parse(
    text: str,
    *,
    targets: TargetsDoc,
    lexicon_path: str = DEFAULT_LEXICON_PATH,
    conservative: bool = False,
) -> dict[str, Any] | None:
    """从原话分离保留项，生产入口只采用能完整匹配的动作。"""
    # 先摘掉排除项与「已经够 X」再交给匹配器：否则「别开降噪」会被 switches 命中成
    # toggle noiseFloor=true，方向正好反了（DEMO-1 的第二个坑）。
    core = _normalize_text(text)
    clean_text = (_strip_preserves(core) if conservative
                  else _PROTECT_ENOUGH.sub("", _EXCLUSION_MODULE.sub("", core)))
    plan = _parse_inner(clean_text, targets=targets, lexicon_path=lexicon_path, conservative=conservative)
    if plan is None:
        return None
    pres = preserves(text)
    # 噪声语境下，「轻一点/小一点」修饰的是噪声源，不是总响度（DEMO-2 的错）。
    if not conservative and _NOISE_CONTEXT.search(core) and plan.get("status") == "ok":
        kept = [op for op in plan.get("ops") or [] if op.get("target") != "loudness"]
        if len(kept) != len(plan.get("ops") or []):
            if not kept:
                return _unsupported("好，按你的要求保持")
            plan = {**plan, "ops": kept}
    return _filter_ops_by_preserves(plan, pres)


@lru_cache(maxsize=1)
def _recipe_phrases():
    recipes = json.loads((_HERE / "contract/tuning-recipes.json").read_text(encoding="utf-8"))
    phrases = {}
    for recipe in recipes:
        name = recipe["name"]
        for text in [*recipe["utterances"], name + "配方", "应用" + name + "配方", "用" + name + "起步"]:
            phrases[_normalize_text(normalize_speech(text)).casefold()] = recipe
    return phrases


@lru_cache(maxsize=1)
def _parameter_names():
    entries = json.loads((_HERE / "lexicons/parameter-examples.zh.json").read_text(encoding="utf-8"))
    names = {}
    for item in entries:
        for text in (item["id"], item["name"], item["alias"]):
            label = _normalize_text(normalize_speech(text)).casefold()
            names[label] = item["id"]
            if label.endswith("时间"):
                names[label[:-2]] = item["id"]
    names.setdefault("压缩补偿增益", "comp.MakeUpGain")
    for band in range(1, 8):
        for field, terms in {"type": ("滤波器类型", "类型编号", "类型"), "gain": ("增益量", "增益"),
                             "q": ("品质因数", "q值"), "freq": ("中心频率", "频率")}.items():
            key = f"eq.band{band}.{field}"
            names[_normalize_text(key)] = key
            for term in terms:
                names[f"第{band}段{term}"] = key
        for field in ("freq", "gain", "q"):
            key = f"eq.band{band}.{field}"
            names[_normalize_text(key)] = key
    return sorted(names.items(), key=lambda pair: -len(pair[0]))


_ABSOLUTE = re.compile(
    r"(?:的?值)?(?:请|帮我)?(?:设(?:置)?[成为到]?|定[为到成在]?|调[成到为]|改[为成到]|用|给|=)"
    r"(?P<value>[+-]?\d+(?:\.\d+)?)(?P<unit>kHz|Hz|ms|秒|s|dB|档|倍|比1)?(?:吧|就好)?", re.I
)
_UNIT_SCALE = {("khz", "Hz"): 1000, ("ms", "s"): 0.001, ("s", "ms"): 1000}
_OFFSET = re.compile(r"(?:在(?:当前|原)值(?:上|基础上)?|单独|再|往上|往下)*"
                     r"(?P<verb>提高|增加|加上|加|提升|上调|降低|减少|减去|减掉|减|下调|削减|升|降)"
                     r"(?P<value>\d+(?:\.\d+)?)(?P<unit>kHz|Hz|ms|秒|s|dB|档|倍)?(?:吧|就好)?", re.I)


def _parse_parameter(core: str, targets: TargetsDoc, *, conservative: bool = False):
    text = _normalize_text(normalize_speech(core)).casefold()
    text = re.sub(r"(?:只改这[一1]项|只动这[一1]项|别动别的)$", "", text).replace("的", "")
    text = re.sub(r"在(?:原有|现有|现值|当前|原)(?:参数|数值|值)?(?:基础)?上", "", text)
    # EQ 段后跟 dB 增减量时，单位已明确指向增益。
    text = re.sub(r"(第[1-7]段)(?=(?:再)?(?:提高|增加|加|降低|减少|减|上调|下调)\d+(?:\.\d+)?db)", r"\1增益", text)
    for name, key in _parameter_names():
        if name not in text or key not in targets.param_ids:
            continue
        before, after = text.split(name, 1)
        # 只接受完整的单项指令。含其它条件或否定时留给上层判别。
        if not re.fullmatch(r"(?:小唐|请|麻烦|帮我|给我|只|把|将|我想|想要|现在|均衡|均衡器|eq)*", before):
            return None
        offset = _OFFSET.fullmatch(after)
        match = offset or _ABSOLUTE.fullmatch(after)
        if not match:
            if not conservative and re.search(r"(?:提高|降低|增加|减少|加|减)[+-]?\d", after):
                return clarify("请说明要设成的绝对值")
            return None
        spec = (targets.param_specs or {}).get(key)
        if not spec:
            return None
        value = float(match["value"])
        unit = (match["unit"] or "").lower().replace("秒", "s")
        if unit in ("档", "倍", "比1"):
            if spec["unit"] or (unit == "比1" and not (key == "comp.Rate" or key.endswith(".ratio"))):
                return clarify("请确认这个参数的单位")
            unit = ""
        if unit and unit != spec["unit"].lower():
            scale = _UNIT_SCALE.get((unit, spec["unit"]))
            if scale is None:
                return clarify("请确认这个参数的单位")
            value *= scale
        value = round(value, 7)
        if offset:
            if (spec["min"], spec["max"], spec["step"]) == (0, 1, 1) or key.lower().endswith((".type", ".mode")):
                return clarify("请指定开关状态或模式")
            if offset["verb"] in ("降低", "减少", "减去", "减掉", "减", "下调", "削减", "降"):
                value = -value
            return _ok([{"kind": "offset", "param": key, "value": _fmt_number(value)}], "按当前值增减参数")
        if not spec["min"] <= value <= spec["max"]:
            return clarify("目标值超出范围，请换个数值")
        return _ok([{"kind": "set", "param": key, "value": _fmt_number(value)}], "按指定值设置参数")
    return None


def _parse_clause(core: str, lexicon: Lexicon, targets: TargetsDoc, *, conservative: bool = False) -> dict[str, Any] | None:
    if not core:
        return None

    # 旁路与启用方向相反，取消旁路则恢复处理。兼容 ASR 的「三」和「3」。
    module = r"(?:三|3)(?:分频|段)(?:动态|压缩)(?:处理|器)?"
    bypass = re.fullmatch(
        rf"(?:请|帮我|把|将|先|暂时)*(?:{module}(?:的)?(?:先|暂时)?(?P<post>取消旁路|旁路取消|旁路)|"
        rf"(?P<pre>取消旁路|旁路){module})(?:掉|一下|吧)?", core
    )
    if bypass:
        on = (bypass["pre"] or bypass["post"]) in ("取消旁路", "旁路取消")
        return _ok([{"kind": "toggle", "target": "multiband", "on": on}], "恢复三分频动态" if on else "旁路三分频动态")
    precise = _parse_parameter(core, targets, conservative=conservative)
    if precise is not None:
        return precise
    if conservative and re.search(r"(?:噪声门高通|高通频率|分频点|分界|预增益|压缩比|补偿增益|释放时间|启动时间)", core) and re.search(r"第[1-7一二三四五六七]段", core):
        return None
    # 子参数的专有词与普通听感词经常重叠（例如「压缩器的恢复」）。
    switch = _parse_switch(core, lexicon, conservative=conservative)
    if switch and switch["ops"][0]["target"] in ("multiband", "signalMute"):
        return switch
    if re.search(r"分界|分频|(?:电平|信号).{0,5}静音|(?:灯效|灯光).{0,4}选|门限|阈值|软膝|拐点|释放|攻击时间|启动时间|预增益|补偿增益|压缩比|前置增益", core):
        return None
    if _SIMPLE_WARM_STYLE.fullmatch(core):
        return _ok([{"kind": "tune", "target": "warmth", "direction": "more", "strength": "slight"}], "稍微增加暖度")
    core = _SOUND_LIGHT_METAPHOR.sub("", core)

    # 优先级 1：含"模式/音色"或整句就是说法 → scene / tone / scenario。
    preset = _parse_preset(core, lexicon, targets, conservative=conservative)
    if preset is not None:
        return preset

    # 优先级 2：命中 switches → toggle（先于 entries，否则"关掉压缩"会被判成 compression 减弱）。
    switch = _parse_switch(core, lexicon, conservative=conservative)
    if switch is not None:
        return switch

    # 优先级 3 / 3b / 3c：频段寻址（band 或 centerHz）。
    addressed = _parse_addressed(core, lexicon, targets, conservative=conservative)
    if addressed is not None:
        return addressed

    # 优先级 4 / 5：entries，数组顺序取第一个命中，每个 target 一个 op，最多 3 个。
    return _parse_tune(core, lexicon, conservative=conservative)


def _parse_preset(core: str, lexicon: Lexicon, targets: TargetsDoc, *, conservative: bool = False) -> dict[str, Any] | None:
    skeleton = _skeleton(core)
    if conservative:
        skeleton = re.sub(r"^(?:打开|切换|切到)", "", skeleton)
        explicit = re.fullmatch(r"音色(?:预设)?(?:切换?[到为成]|换[成到])(.+?)(?:[那这]?[一1]?档)?", skeleton)
        if explicit:
            name = explicit[1]
            for tone, label in _TONE_SAY.items():
                if label == name and tone in targets.tones:
                    return _ok([{"kind": "tone", "tone": tone}], f"切到{label}音色")
    tone_first = "音色" in core
    groups: list[tuple[tuple[_Rule, ...], str]] = (
        [(lexicon.tones, "tone"), (lexicon.scenes, "scene")]
        if tone_first
        else [(lexicon.scenes, "scene"), (lexicon.tones, "tone")]
    )
    for rules, kind in groups:
        for rule in rules:
            best = _best_alias(core, (rule,))
            if best is None:
                continue
            alias = best[1]
            allowed = skeleton == alias if conservative else _preset_allowed(core, alias, skeleton)
            if not allowed:
                continue
            if kind == "scene":
                scene = str(rule.payload.get("scene"))
                return _ok([{"kind": "scene", "scene": scene}], f"切到{_SCENE_SAY.get(scene, scene)}")
            tone = str(rule.payload.get("tone"))
            return _ok([{"kind": "tone", "tone": tone}], f"切到{_TONE_SAY.get(tone, tone)}音色")

    if conservative and not any(marker in core for marker in _PRESET_MARKERS):
        return None
    # 场景词表（8 种）在 L1 里没有独立的 op 类型：投影成它的 baseScene 场景切换，
    # 额外补丁（如直播的 enc.Level+1）属于 L2，由 4.1 的 rules.json 负责。
    for rule in lexicon.scenarios:
        best = _best_alias(core, (rule,))
        if best is None:
            continue
        allowed = skeleton == best[1] if conservative else _preset_allowed(core, best[1], skeleton)
        if not allowed:
            continue
        scenario_id = str(rule.payload.get("scenario"))
        base_scene = next(
            (spec.base_scene for spec in targets.scenarios if spec.id == scenario_id), ""
        )
        if base_scene not in (targets.scenes or (base_scene,)):
            base_scene = ""
        if not base_scene:
            return None
        return _ok(
            [{"kind": "scene", "scene": base_scene}],
            f"切到{_SCENE_SAY.get(base_scene, base_scene)}",
        )
    return None


_CONFIRM_CONTROLS = {
    "mute": r"(?:麦克风|话筒)(?:的)?静音",
    "monitor": r"(?:耳机)?监听",
    "signalMute": r"电平(?:信号)?静音|信号静音",
}
_SWITCH_ON = r"打开|开启|启用|开"
_SWITCH_OFF = r"关掉|关闭|取消|关|解除"
_SWITCH_ACTION = rf"(?:{_SWITCH_ON}|{_SWITCH_OFF})"


def _parse_explicit_switch(core: str, controls: dict[str, str]) -> dict[str, Any] | None:
    core = _skeleton(core).removesuffix("但")
    core = core.removeprefix("直接")
    mute_match = re.fullmatch(r"(?:(?:把|将)?(?:麦克风|话筒)(?:先)?静音|静音(?:麦克风|话筒))", core)
    if mute_match and "mute" in controls:
        return _ok([{"kind": "toggle", "target": "mute", "on": True}], _TOGGLE_SAY["mute"][0])
    for target, names in controls.items():
        noun = rf"(?:{names})"
        match = re.fullmatch(rf"(?:(?P<before>{_SWITCH_ACTION}){noun}|{noun}(?P<after>{_SWITCH_ACTION}))", core)
        if match:
            on = bool(re.fullmatch(_SWITCH_ON, match["before"] or match["after"]))
            return _ok([{"kind": "toggle", "target": target, "on": on}], _TOGGLE_SAY[target][0 if on else 1])
    return None


def _parse_switch(core: str, lexicon: Lexicon, *, conservative: bool = False) -> dict[str, Any] | None:
    if conservative:
        explicit = _parse_explicit_switch(core, {**_CONFIRM_CONTROLS, "noiseFloor": r"(?:环境)?降噪"})
        if explicit:
            return explicit
    best = _best_alias(core, lexicon.switches)
    if best is None:
        return None
    rule, alias = best
    if conservative:
        skeleton = re.sub(r"^(?:麦上的?|麦克风上的?)(?:氛围)?(?=灯)", "", _skeleton(core))
        if skeleton != alias:
            return None
    target = str(rule.payload.get("target"))
    on = bool(rule.payload.get("on"))
    phrases = _TOGGLE_SAY.get(target, (f"打开{target}", f"关掉{target}"))
    return _ok([{"kind": "toggle", "target": target, "on": on}], phrases[0] if on else phrases[1])


_RELATIVE_EQ_HINT = re.compile(
    r"(?:再(?:往上|往下)?(?:抬|提|加|增|减|降|削|移|调)|(?:往上|往下)(?:移|减|加|调)|(?:当前|原值|现值)(?:的)?(?:基础上)?|(?:减掉|减去|削掉|加上))(?!到|成|为)"
)


def _parse_addressed(
    core: str, lexicon: Lexicon, targets: TargetsDoc, *, conservative: bool = False
) -> dict[str, Any] | None:
    bad_band = re.search(r"第(?:0|[89]|[1-9]\d+)段", core)
    if bad_band is not None:
        return None
    band_match = lexicon.band_param.search(core)
    if band_match is not None:
        groups = band_match.groupdict()
        band = _band_number(groups.get("band"))
        if band is None or not 1 <= band <= 7:
            return None
        if conservative and re.search(r"滤波器|换成.*(?:低架|高架|高通|低通|峰值|搁架)|改成.*(?:低架|高架|高通|低通|峰值|搁架)|(?:低架|高架|高通|低通|峰值|搁架).*位置", core):
            return None
        if lexicon.band_param.search(core, band_match.end()):
            return None if conservative else clarify("请一次说一个均衡段和要调整的值")
        field = _field_of(groups.get("field")) or _field_in_window(core, band_match.end()) or "gain"
        after = [item for item in _numbers(core) if item[0] >= band_match.end()]
        before = [item for item in _numbers(core) if item[1] <= band_match.start()]
        picked = after or before
        if picked:
            if len(picked) > 1:
                return None if conservative else clarify("请说明这个均衡段要设为哪个数值")
            if conservative and _RELATIVE_EQ_HINT.search(core):
                return None
            if after and _RELATIVE_WITH_NUMBER.search(core[band_match.end():picked[0][0]]):
                return None if conservative else clarify("请说要设为多少，或说提高一点、降低一点")
            value = picked[0][2]
            param = f"eq.band{band}.{field}"
            # 任务书 §5：band 越界 / param 不在 72 项内 / 数字不接地 → 丢弃该 op（全丢即 None）。
            if not math.isfinite(value):
                return None
            if param not in targets.param_ids:
                return None
            if not _grounded(core, value):
                return None
            say = f"第{_CN_BAND_TEXT[band - 1]}段{_FIELD_SAY[field]}设为 {_fmt_number(value)}{_FIELD_UNIT[field]}"
            return _ok([{"kind": "set", "param": param, "value": _fmt_number(value)}], say)
        direction = _direction(core)
        strength = _strength(core, lexicon)
        say = f"把第{_CN_BAND_TEXT[band - 1]}段{_FIELD_SAY[field]}{'压一压' if direction == 'less' else '提一提'}"
        return _ok(
            [{"kind": "eq", "band": band, "field": field, "direction": direction, "strength": strength}],
            say,
        )

    hz_match = lexicon.hz_param.search(core)
    if hz_match is None:
        return None
    if conservative and re.search(r"噪声门高通|高通频率|分频点|分界|低中|中高|再(?:往[上下])?(?:调|降|升|减|加)", core):
        return None
    try:
        hz = float(hz_match.group("hz"))
    except (TypeError, ValueError):
        return None
    unit = re.sub(r"[\d.\s]+", "", hz_match.group(0)).lower()
    if unit in ("k", "khz", "千赫", "k赫兹"):
        hz *= 1000.0
    if hz <= 0 or not math.isfinite(hz):
        return None
    band_spec = _nearest_band(hz, targets.bands)
    if band_spec is None:
        return None
    if band_spec.kind in ("hpf", "lpf"):
        # 任务书 §4.1(3c)：落在 HPF/LPF 段上不产出 eq op，而是解释一句。
        return _unsupported(_HZ_FILTER_SAY)
    field = _field_in_text(core)
    direction = _direction(core)
    strength = _strength(core, lexicon)
    say = f"把{_fmt_number(hz)}Hz 附近{_FIELD_SAY[field]}{'压一压' if direction == 'less' else '提一提'}"
    return _ok(
        [
            {
                "kind": "eq",
                "centerHz": _fmt_number(hz),
                "field": field,
                "direction": direction,
                "strength": strength,
            }
        ],
        say,
    )


def _parse_listening_goal(core: str, lexicon: Lexicon) -> dict[str, Any] | None:
    if _CLEAR_GOAL.fullmatch(core):
        strength = _strength(core, lexicon)
        return _ok([{"kind": "tune", "target": "clarity", "direction": "more", "strength": strength}],
                   "提一点人声清晰度" if strength == "slight" else "提高人声清晰度")
    # 「太阴沉了，想亮一点」的「太」修饰现状。只根据请求部分判方向和幅度。
    if any(word in core for word in ("阴沉", "暗", "高频", "高音", "亮度")):
        if re.search(r"怎么|怎样|为什么|是什么|会不会|能否解释", core):
            return _unsupported("收到，保留当前音色")
        if "还是" in core or re.search(r"(?:暗|阴沉).*?(?:但|同时|又要).{0,8}亮", core):
            return clarify("你希望这次变亮、变暗，还是保持当前音色？")
        excess = _EXCESS_BRIGHT.match(core)
        goal = core[excess.end():] if excess else core
        direction = None
        target = "brightness"
        if _DARK_GOAL.fullmatch(goal) or _HIGH_CUT.fullmatch(goal):
            direction = "less"
        else:
            complaint = _EXCESS_DARK.match(core)
            negated = _NEGATED_DARK.match(core)
            lead = complaint or negated
            if lead:
                goal = core[lead.end():]
                alternative = _OTHER_TONE_GOAL.fullmatch(goal)
                if _BRIGHT_GOAL.fullmatch(goal):
                    direction = "more"
                elif alternative:
                    target = "muddiness" if alternative["quality"] == "闷" else "warmth"
                    direction = "more"
                elif not goal and negated:
                    return _unsupported("好，保持当前音色")
                elif not goal and complaint:
                    direction, goal = "more", core
                elif goal:
                    return clarify("你希望变亮、变暗，还是调整另一项听感？")
        if direction:
            strength = _strength(goal, lexicon)
            if re.search(r"略微|稍微|轻轻|点儿|一些|一丁点|1丁点|阴沉点", goal) and strength == "medium":
                strength = "slight"
            name = _TUNE_SAY_NAME.get(target, target)
            verb = "调低" if direction == "less" else "调高"
            return _ok([{"kind": "tune", "target": target, "direction": direction, "strength": strength}],
                       ("稍微" if strength == "slight" else "") + verb + name)
    if re.fullmatch(r"(?:我想|想|请|帮我|给|让|这段话|人声|声音|音色)*(?:加|添)(?:一?点|一些|少许)闷感", core):
        return _ok([{"kind": "tune", "target": "muddiness", "direction": "more", "strength": "slight"}], "稍微增加闷感")
    return None


_TUNE_UP = r"往上(?:调|拨|推|挪)?|调高|调大|提高|抬高|加强|增强|加重|加大|增加|上调|抬|提|加|升|更重"
_TUNE_DOWN = r"往下(?:调|拨|拉|挪)?|往弱(?:里挪)?|调低|调小|降低|下调|减弱|削减|减少|减小|放松|放掉|松开|减轻|减|降|削|轻|收|退"
_TUNE_CHANGE = rf"(?:{_TUNE_UP}|{_TUNE_DOWN})"
_TUNE_AMOUNT = r"(?:一?点(?:点|儿)?|一些|些|一下|一丝|[一1]丁点|[一1]小?(?:档|截|格)|半步)"
_TUNE_MODIFIER = r"(?:稍微|稍稍|略微|轻轻|微微|轻微|小幅|大幅|明显|[一1]点点|再)*"
_TUNE_SUFFIX = rf"(?:{_TUNE_AMOUNT})?(?:吧|吗|呢|好吗|就行|就好)?"
_DIRECTIONAL_TARGETS = {
    "lowEnd": r"(?:重低音|低音|低频|低端)(?:的?(?:量感|增益|部分))?",
    "loudness": r"(?:总|整体|输出|麦的?|麦克风(?:的)?|人声|整路麦的?)*(?:音量|响度)",
    "compression": r"(?:动态)?压缩(?:器)?(?:的?(?:控制量|强度|力度|效果))?",
    "noiseFloor": r"(?:环境)?降噪(?:的?强度)?",
    "brightness": r"亮度",
}
_BARE_TUNE_OBJECTS = {"低音", "低频", "低端", "重低音", "压缩", "音量", "响度", "底噪", "噪音", "噪声", "安静一点"}


def _parse_direct_tune(core: str, lexicon: Lexicon) -> dict[str, Any] | None:
    for target, nouns in _DIRECTIONAL_TARGETS.items():
        noun = rf"(?:{nouns})"
        match = re.fullmatch(
            rf"{_TONE_PREFIX}(?:{noun}(?:给我|帮我|能|可以|想|往)?{_TUNE_MODIFIER}(?P<after>{_TUNE_CHANGE}){_TUNE_SUFFIX}"
            rf"|{_TUNE_MODIFIER}(?P<before>{_TUNE_CHANGE})(?:{_TUNE_AMOUNT})?{noun}{_TUNE_SUFFIX})", core,
        )
        if match:
            more = bool(re.fullmatch(_TUNE_UP, match["before"] or match["after"]))
            if target == "noiseFloor":
                more = not more
            direction = "more" if more else "less"
            strength = _strength(core, lexicon)
            name = _TUNE_SAY_NAME[target]
            return _ok([{"kind": "tune", "target": target, "direction": direction, "strength": strength}],
                       f"把{name}的地方{'提一提' if more else '收一收'}")

    # Only a complete alias with harmless framing can replace a model interpretation.
    # A bare noun in a longer clause carries neither direction nor permission.
    prefix = _TONE_PREFIX + r"(?:的这个|现在|老是|一直|听上去|听起来|讲话|说话|调|提|稍微|有点|有些|太|很|再)*"
    for rule in lexicon.entries:
        for match in rule.regex.finditer(core):
            if match.group() in _BARE_TUNE_OBJECTS:
                continue
            if re.fullmatch(prefix, core[:match.start()]) and re.fullmatch(_TUNE_SUFFIX, core[match.end():]):
                target, direction = rule.payload["target"], rule.payload["direction"]
                strength = _strength(core, lexicon)
                name = _TUNE_SAY_NAME[target]
                return _ok([{"kind": "tune", "target": target, "direction": direction, "strength": strength}],
                           f"把{name}的地方{'提一提' if direction == 'more' else '收一收'}")
    return None


def _parse_tune(core: str, lexicon: Lexicon, *, conservative: bool = False) -> dict[str, Any] | None:
    listening = _parse_listening_goal(core, lexicon)
    if listening is not None:
        return listening
    if conservative:
        return _parse_direct_tune(core, lexicon)
    strength = _strength(re.sub(r"(?:音量|响度)落差太大", "", core), lexicon)
    # 「音量差」和「轻声和大声」描述动态，不能由「音量」或「大声」再命中总体响度。
    level_text = _DYNAMIC_LEVEL_WORDS.sub("", core)
    # “噪声门”的名称包含“噪声”。“底噪再压一点”里的“压”也只描述降噪。
    noise_text = core.replace("噪声门", "").replace("噪音门", "")
    noise_source = r"(?:底噪|噪音|噪声(?!门)|风扇声|沙沙声|空调底声)"
    compression_text = re.sub(
        rf"{noise_source}(?:给我|帮我|稍微|轻轻|能不能|想)?再压一点|再压一点(?:背景|持续的)?{noise_source}",
        "", core,
    )
    scoped = {"loudness": level_text, "compression": compression_text, "noiseFloor": noise_text}
    # “低音”只指定对象。把动词绑定到它，避免裸词的默认方向覆盖明确指令。
    bass_directions = set()
    for match in _BASS_CHANGE.finditer(core):
        if re.search(r"(?:别|不要|不用|不想)(?:再|把|将|我的|稍微)*$", core[:match.start()]):
            return _unsupported("好，保持当前低音")
        verb = match["after"] or match["before"]
        bass_directions.add("less" if verb in _BASS_DOWN else "more")
    if bass_directions and (len(bass_directions) > 1 or re.search(r"还是|或者|怎么|为什么|会怎样|会怎么样|有什么区别", core)):
        return clarify("想增加低音、减少低音，还是只问效果？")
    ops: list[dict[str, Any]] = []
    seen: set[str] = set()
    for rule in lexicon.entries:  # 数组顺序即契约，不许按 target 排序
        target = str(rule.payload.get("target"))
        if target in seen:
            continue
        if target == "lowEnd" and bass_directions:
            if rule.payload["direction"] not in bass_directions:
                continue
        elif not rule.regex.search(scoped.get(target, core)):
            continue
        seen.add(target)
        direction = str(rule.payload.get("direction"))
        ops.append({"kind": "tune", "target": target, "direction": direction, "strength": strength})
        if len(ops) >= 3:
            break
    if not ops:
        return None
    names = [_TUNE_SAY_NAME.get(op["target"], op["target"]) for op in ops]
    directions = {op["direction"] for op in ops}
    if len(directions) == 1:
        verb = "收一收" if ops[0]["direction"] == "less" else "提一提"
    else:
        verb = "调一调"
    if len(ops) == 1:
        say = f"把{names[0]}的地方{verb}"
    else:
        say = f"把{'、'.join(names)}的地方一起{verb}"
    return _ok(ops, say)


def parse_control(
    text: str,
    *,
    lexicon_path: str = DEFAULT_LEXICON_PATH,
) -> str | None:
    """确认和撤销只接受完整短语，避免「还行，但别改」误提交待确认操作。"""

    lexicon = load_lexicon(lexicon_path)
    core = _strip_wake(_normalize_text(text), load_targets().wake_prefixes)
    if lexicon.undo.fullmatch(core):
        return "undo"
    if lexicon.confirm.fullmatch(core):
        return "confirm"
    # 允许「好，撤销」这种完整的组合，而「撤销静音」等参数指令交给正常意图层。
    if re.fullmatch(f"(?:{lexicon.confirm.pattern})(?:{lexicon.undo.pattern})", core):
        return "undo"
    return None


# ---------------------------------------------------------------------------
# 自检表（30 条主表 + 8 条补充分组）
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SelftestCase:
    cid: int
    group: str
    text: str
    # None = 期望未命中；否则是 L1 的部分断言（status / ops 逐项子集 / say）
    expect: dict[str, Any] | None
    note: str = ""


# 主表 30 条：13 个 tune target、7 个 toggle、5 个 scene、4 个 tone、1 条未命中。
SELFTEST_CASES: tuple[SelftestCase, ...] = (
    SelftestCase(1, "tune", "把声音调亮一点", {"ops": [{"kind": "tune", "target": "brightness", "direction": "more", "strength": "slight"}]}, "brightness.more"),
    SelftestCase(2, "tune", "再暖一点", {"ops": [{"kind": "tune", "target": "warmth", "direction": "more"}]}, "warmth.more"),
    SelftestCase(3, "tune", "低音再多一点", {"ops": [{"kind": "tune", "target": "lowEnd", "direction": "more"}]}, "lowEnd.more"),
    SelftestCase(4, "tune", "声音有点闷", {"ops": [{"kind": "tune", "target": "muddiness", "direction": "less", "strength": "slight"}], "say": "把闷的地方收一收"}, "任务书 §4.2 样例"),
    SelftestCase(5, "tune", "人声再清楚一点", {"ops": [{"kind": "tune", "target": "clarity", "direction": "more"}]}, "clarity.more"),
    SelftestCase(6, "tune", "齿音有点重", {"ops": [{"kind": "tune", "target": "sibilance", "direction": "less"}]}, "sibilance.less"),
    SelftestCase(7, "tune", "有点刺耳", {"ops": [{"kind": "tune", "target": "harshness", "direction": "less"}]}, "harshness.less"),
    SelftestCase(8, "tune", "底噪有点大", {"ops": [{"kind": "tune", "target": "noiseFloor", "direction": "less"}]}, "noiseFloor.less"),
    SelftestCase(9, "tune", "声音忽大忽小", {"ops": [{"kind": "tune", "target": "compression", "direction": "more"}]}, "compression.more"),
    SelftestCase(10, "tune", "声音太小了", {"ops": [{"kind": "tune", "target": "loudness", "direction": "more"}]}, "loudness.more"),
    SelftestCase(11, "tune", "气口太明显", {"ops": [{"kind": "tune", "target": "gate", "direction": "less"}]}, "gate.less"),
    SelftestCase(12, "tune", "一喊就破音", {"ops": [{"kind": "tune", "target": "limiter", "direction": "more"}]}, "limiter.more"),
    SelftestCase(13, "tune", "换个灯效", {"ops": [{"kind": "tune", "target": "rgbMode", "direction": "more"}]}, "rgbMode.more"),
    SelftestCase(14, "toggle", "打开降噪", {"ops": [{"kind": "toggle", "target": "noiseFloor", "on": True}]}, "noiseFloor on"),
    SelftestCase(15, "toggle", "关掉压缩", {"ops": [{"kind": "toggle", "target": "compression", "on": False}]}, "§6.3 歧义：不是 compression less"),
    SelftestCase(16, "toggle", "开防爆音", {"ops": [{"kind": "toggle", "target": "limiter", "on": True}]}, "limiter on"),
    SelftestCase(17, "toggle", "关掉噪声门", {"ops": [{"kind": "toggle", "target": "gate", "on": False}]}, "gate off"),
    SelftestCase(18, "toggle", "把灯打开", {"ops": [{"kind": "toggle", "target": "rgbMode", "on": True}]}, "rgbMode on"),
    SelftestCase(19, "toggle", "静音", {"ops": [{"kind": "toggle", "target": "mute", "on": True}]}, "mute on"),
    SelftestCase(20, "toggle", "打开监听", {"ops": [{"kind": "toggle", "target": "monitor", "on": True}]}, "monitor on"),
    SelftestCase(21, "scene", "切换安静房间", {"ops": [{"kind": "scene", "scene": "quiet"}]}, "quiet"),
    SelftestCase(22, "scene", "切换到游戏模式", {"ops": [{"kind": "scene", "scene": "game"}]}, "game"),
    SelftestCase(23, "scene", "打开播客模式", {"ops": [{"kind": "scene", "scene": "podcast"}]}, "podcast"),
    SelftestCase(24, "scene", "唱歌模式", {"ops": [{"kind": "scene", "scene": "sing"}]}, "sing"),
    SelftestCase(25, "scene", "自定义模式", {"ops": [{"kind": "scene", "scene": "custom"}]}, "scene 先于 tone（同一说法两边都有）"),
    SelftestCase(26, "tone", "温暖模式", {"ops": [{"kind": "tone", "tone": "warm"}]}, "§6.3 歧义：不是 warmth 维度"),
    SelftestCase(27, "tone", "明亮音色", {"ops": [{"kind": "tone", "tone": "bright"}]}, "bright"),
    SelftestCase(28, "tone", "人声增强", {"ops": [{"kind": "tone", "tone": "vocal"}]}, "vocal"),
    SelftestCase(29, "tone", "原声模式", {"ops": [{"kind": "tone", "tone": "flat"}]}, "flat"),
    SelftestCase(30, "miss", "放首歌", None, "与调参无关"),
)

# 补充分组 8 条：eq 频段寻址 3 条、多意图 2 条、explainOnly 2 条、未命中 1 条。
SELFTEST_EXTRA: tuple[SelftestCase, ...] = (
    SelftestCase(31, "eq", "第四段增益压一点", {"ops": [{"kind": "eq", "band": 4, "field": "gain", "direction": "less", "strength": "slight"}]}, "band 寻址（任务书 3b）"),
    SelftestCase(32, "eq", "第六段增益提到3dB", {"ops": [{"kind": "set", "param": "eq.band6.gain", "value": 3}], "say": "第六段增益设为 3dB"}, "任务书 §4.2 样例（数字接地）"),
    SelftestCase(33, "eq", "250赫兹压一点", {"ops": [{"kind": "eq", "centerHz": 250, "field": "gain", "direction": "less", "strength": "slight"}]}, "centerHz 寻址（任务书 3c）"),
    SelftestCase(34, "multi", "又闷又刺", {"ops": [{"kind": "tune", "target": "muddiness", "direction": "less"}, {"kind": "tune", "target": "sibilance", "direction": "less"}]}, "任务书 §6.4 样例：2 个 op"),
    SelftestCase(35, "multi", "声音有点闷又有点刺耳", {"ops": [{"kind": "tune", "target": "muddiness", "direction": "less"}, {"kind": "tune", "target": "harshness", "direction": "less"}]}, "多意图：2 个 op"),
    SelftestCase(36, "explainOnly", "房间里有回音", {"status": "unsupported", "ops": [], "say": "@explain:echo"}, "识别但不写参数"),
    SelftestCase(37, "explainOnly", "一直有电流声", {"status": "unsupported", "ops": [], "say": "@explain:hum"}, "识别但不写参数"),
    SelftestCase(38, "miss", "今天天气怎么样", None, "与调参无关"),
    SelftestCase(39, "toggle", "打开三分频动态", {"ops": [{"kind": "toggle", "target": "multiband", "on": True}]}, "分频动态开关"),
    SelftestCase(40, "toggle", "取消电平信号静音", {"ops": [{"kind": "toggle", "target": "signalMute", "on": False}]}, "电平静音开关"),
)


def _resolve_expected_say(expect: dict[str, Any], targets: TargetsDoc) -> dict[str, Any]:
    resolved = dict(expect)
    say = resolved.get("say")
    if isinstance(say, str) and say.startswith("@explain:"):
        resolved["say"] = targets.explain.get(say.split(":", 1)[1], "")
    return resolved


def evaluate_case(case: SelftestCase, *, targets: TargetsDoc) -> tuple[bool, Any]:
    """跑一条自检：返回 (是否判对, 实际结果)。"""

    actual = parse(case.text, targets=targets)
    if case.expect is None:
        return actual is None, actual
    if actual is None:
        return False, actual
    expected = _resolve_expected_say(case.expect, targets)
    if actual.get("status") != expected.get("status", "ok"):
        return False, actual
    want_ops = expected.get("ops")
    if want_ops is not None:
        got_ops = actual.get("ops") or []
        if len(got_ops) != len(want_ops):
            return False, actual
        for got, want in zip(got_ops, want_ops):
            for key, value in want.items():
                if got.get(key) != value:
                    return False, actual
    if "say" in expected and actual.get("say") != expected["say"]:
        return False, actual
    return True, actual


def _brief(actual: Any) -> str:
    if actual is None:
        return "None"
    status = actual.get("status")
    parts: list[str] = []
    for op in actual.get("ops") or []:
        kind = op.get("kind")
        if kind == "tune":
            parts.append(f"tune {op.get('target')}.{op.get('direction')}.{op.get('strength')}")
        elif kind == "eq":
            where = f"band{op.get('band')}" if "band" in op else f"{op.get('centerHz')}Hz"
            parts.append(f"eq {where}.{op.get('field')}.{op.get('direction')}.{op.get('strength')}")
        elif kind == "toggle":
            parts.append(f"toggle {op.get('target')}={'on' if op.get('on') else 'off'}")
        elif kind in ("set", "offset"):
            parts.append(f"{kind} {op.get('param')}={op.get('value')}")
        elif kind == "scene":
            parts.append(f"scene {op.get('scene')}")
        elif kind == "tone":
            parts.append(f"tone {op.get('tone')}")
        else:
            parts.append(str(kind))
    if status != "ok":
        parts.append(f"[{status}]")
    parts.append(f"say={actual.get('say')!r}")
    return " | ".join(parts)


def _brief_expected(case: SelftestCase, targets: TargetsDoc) -> str:
    if case.expect is None:
        return "None（未命中）"
    expected = _resolve_expected_say(case.expect, targets)
    return _brief({"status": expected.get("status", "ok"), "ops": expected.get("ops") or [], "say": expected.get("say")})


def _coverage(rows: list[dict[str, Any]], targets: TargetsDoc) -> dict[str, Any]:
    tune = {target: 0 for target in targets.tune}
    toggle = {target: 0 for target in targets.toggle}
    scenes = {scene: 0 for scene in targets.scenes}
    tones = {tone: 0 for tone in targets.tones}
    eq_rows = multi_rows = explain_rows = miss_rows = 0
    for row in rows:
        ops = (row.get("actual") or {}).get("ops") or []
        status = (row.get("actual") or {}).get("status")
        if row["group"] == "eq":
            eq_rows += 1
        if row["group"] == "multi":
            multi_rows += 1
        if status == "unsupported":
            explain_rows += 1
        if row.get("actual") is None:
            miss_rows += 1
        for op in ops:
            kind = op.get("kind")
            if kind == "tune" and op.get("target") in tune:
                tune[op["target"]] += 1
            elif kind == "toggle" and op.get("target") in toggle:
                toggle[op["target"]] += 1
            elif kind == "scene" and op.get("scene") in scenes:
                scenes[op["scene"]] += 1
            elif kind == "tone" and op.get("tone") in tones:
                tones[op["tone"]] += 1
    return {
        "tuneTargets": {"covered": sum(1 for v in tune.values() if v), "total": len(tune), "hits": tune},
        "toggleTargets": {"covered": sum(1 for v in toggle.values() if v), "total": len(toggle), "hits": toggle},
        "scenes": {"covered": sum(1 for v in scenes.values() if v), "total": len(scenes), "hits": scenes},
        "tones": {"covered": sum(1 for v in tones.values() if v), "total": len(tones), "hits": tones},
        "groups": {"eq": eq_rows, "multi": multi_rows, "explainOnly": explain_rows, "miss": miss_rows},
    }


def _lexicon_counts(lexicon: Lexicon) -> dict[str, int]:
    counts = {
        "entries": len(lexicon.entries),
        "switches": len(lexicon.switches),
        "scenes": len(lexicon.scenes),
        "scenarios": len(lexicon.scenarios),
        "tones": len(lexicon.tones),
        "explainOnly": len(lexicon.explain_only),
    }
    counts["total"] = sum(counts.values())
    counts["totalWithoutExplain"] = counts["total"] - counts["explainOnly"]
    return counts


def run_selftest(*, artifact_path: str | Path | None = SELFTEST_ARTIFACT) -> dict[str, Any]:
    """跑 30 条主表 + 8 条补充分组，打印明细并落 artifacts JSON。"""

    targets = load_targets()
    lexicon = load_lexicon()
    rows: list[dict[str, Any]] = []
    for case in SELFTEST_CASES + SELFTEST_EXTRA:
        ok, actual = evaluate_case(case, targets=targets)
        rows.append(
            {
                "id": case.cid,
                "group": case.group,
                "text": case.text,
                "note": case.note,
                "ok": ok,
                "expect": _brief_expected(case, targets),
                "actual": actual,
            }
        )

    main_rows = rows[: len(SELFTEST_CASES)]
    extra_rows = rows[len(SELFTEST_CASES) :]
    main_pass = sum(1 for row in main_rows if row["ok"])
    extra_pass = sum(1 for row in extra_rows if row["ok"])
    total_pass = main_pass + extra_pass
    main_rate = main_pass / len(main_rows) if main_rows else 0.0
    extra_rate = extra_pass / len(extra_rows) if extra_rows else 0.0
    total_rate = total_pass / len(rows) if rows else 0.0
    threshold = 0.95
    passed = main_rate >= threshold and extra_rate >= threshold

    counts = _lexicon_counts(lexicon)
    coverage = _coverage(rows, targets)

    print(f"parser.py --selftest  (python {sys.version.split()[0]})")
    print(f"targets : {DEFAULT_TARGETS_PATH}")
    print(f"lexicon : {lexicon.path}")
    print(
        "counts  : "
        f"entries={counts['entries']} switches={counts['switches']} scenes={counts['scenes']} "
        f"scenarios={counts['scenarios']} tones={counts['tones']} explainOnly={counts['explainOnly']} "
        f"total={counts['total']} (五类合计 {counts['totalWithoutExplain']})"
    )
    print("")
    label = "主表（30 条）"
    print(f"== {label} ==")
    for row in main_rows:
        flag = "PASS" if row["ok"] else "FAIL"
        print(f"[{row['id']:2d}] {flag} {row['group']:<11} {row['text']}")
        print(f"         actual   : {_brief(row['actual'])}")
        if not row["ok"]:
            print(f"         expected : {row['expect']}")
    print("")
    print("== 补充分组（8 条：eq 3 / 多意图 2 / explainOnly 2 / 未命中 1）==")
    for row in extra_rows:
        flag = "PASS" if row["ok"] else "FAIL"
        print(f"[{row['id']:2d}] {flag} {row['group']:<11} {row['text']}")
        print(f"         actual   : {_brief(row['actual'])}")
        if not row["ok"]:
            print(f"         expected : {row['expect']}")
    print("")
    print(
        f"SUMMARY main {main_pass}/{len(main_rows)} ({main_rate * 100:.1f}%)  "
        f"extra {extra_pass}/{len(extra_rows)} ({extra_rate * 100:.1f}%)  "
        f"total {total_pass}/{len(rows)} ({total_rate * 100:.1f}%)  threshold>={threshold * 100:.0f}%"
    )
    print(
        "COVERAGE tune "
        f"{coverage['tuneTargets']['covered']}/{coverage['tuneTargets']['total']}  toggle "
        f"{coverage['toggleTargets']['covered']}/{coverage['toggleTargets']['total']}  scene "
        f"{coverage['scenes']['covered']}/{coverage['scenes']['total']}  tone "
        f"{coverage['tones']['covered']}/{coverage['tones']['total']}  "
        f"eq={coverage['groups']['eq']} multi={coverage['groups']['multi']} "
        f"explainOnly={coverage['groups']['explainOnly']} miss={coverage['groups']['miss']}"
    )
    print(f"RESULT {'PASS' if passed else 'FAIL'}")

    payload = {
        "v": 1,
        "substage": "3.2",
        "generatedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "python": sys.version.split()[0],
        "targets": DEFAULT_TARGETS_PATH,
        "lexicon": lexicon.path,
        "lexiconCounts": counts,
        "summary": {
            "main": {"total": len(main_rows), "passed": main_pass, "hitRate": round(main_rate, 4)},
            "extra": {"total": len(extra_rows), "passed": extra_pass, "hitRate": round(extra_rate, 4)},
            "total": {"total": len(rows), "passed": total_pass, "hitRate": round(total_rate, 4)},
            "threshold": threshold,
            "passed": passed,
        },
        "coverage": coverage,
        "rows": rows,
    }
    if artifact_path is not None:
        out = Path(artifact_path)
        if not out.is_absolute():
            # 取证文件固定落在仓库根下，从任何工作目录跑 --selftest 都写到同一处。
            out = _REPO_ROOT / out
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"artifact: {out}")
    return payload


def _configure_stdout() -> None:
    # 自检输出含中文，Windows 控制台默认按本地代码页解码，这里统一成 UTF-8 便于取证。
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            pass


def main(argv: list[str]) -> int:
    _configure_stdout()
    args = list(argv)
    artifact: str | None = SELFTEST_ARTIFACT
    if "--no-artifact" in args:
        artifact = None
        args.remove("--no-artifact")
    if "--artifact" in args:
        index = args.index("--artifact")
        if index + 1 >= len(args):
            print("--artifact 需要路径")
            return 2
        artifact = args[index + 1]
        del args[index : index + 2]
    if not args or "--selftest" not in args:
        print("用法: python tools/voice/parser.py --selftest [--artifact <path>|--no-artifact]")
        return 2
    payload = run_selftest(artifact_path=artifact)
    return 0 if payload["summary"]["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

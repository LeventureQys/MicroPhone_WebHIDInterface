# 二期 · 契约缺口清单（contract-gaps）

本文件登记「二期标注需要、当前实现做不到」的每一处，逐条给出**复现 / 预期 / 位置 / 处理状态**。
所有复现都在本机离线跑，命令见各条 `复现`。未获产品改动委托，**生产配置保持原版**；
候选提示与验证夹具在 `二期交付/config/` 与 `二期交付/tools/fixtures/` 里单独试验。

- 复现脚本：`tools/repro_breakpoints.py`（输出 `audit/breakpoints.json`、`audit/breakpoints.md`）
- 选段夹具：`tools/fixtures/eq-band-selection.mjs`
- 执行器探针：`tools/probe-plan.mjs`
- 冻结快照：`snapshot/freeze.json`（本节所有行号对应快照里的文件哈希）

## 状态口径

| 状态 | 含义 |
|---|---|
| `open` | 当前实现做不到，二期的样本**不据此出标签**，只作为缺口登记 |
| `candidate` | 已有候选规格/候选提示在二期目录里试跑，未进生产 |
| `needs-clarify` | 只能靠追问收口，不进 `set`/`eq` 动作 |
| `covered-by-recipe` | 用现有配方能覆盖，但必须区分「点名整套预设」与「描述性微调」两条执行分支 |

---

## CG-1 一句两个诉求被折成一个「听感维度的双动作」，第二个动错了对象

**现象**（任务书 §1 断点 1）
原话 `人声稍靠前一点，风扇底声也轻一点`，规则层给出 `clarity.more/slight` + `loudness.less/slight`。
`clarity` 展开成第 5、6 段增益 +1/+1 dB（正确）；`loudness` 落到 `comp.MakeUpGain −1.5`，
而 `comp.MakeUpGain` 的寄存器下限是 `0`（`src/renderer/src/device/registers.ts:295`，
`0x204B`，`min: 0, max: 60, step: 0.1`），工厂值就是 `0`，夹紧后等于没动。
所以「风扇底声变轻」这件事在物理上**完全没有发生**：`enc.OnOff` 仍是 0、`enc.Level` 仍是 0。

**复现**
```powershell
python "tools/voice/语料补充计划/二期交付/tools/repro_breakpoints.py"
```
`audit/breakpoints.md` 的 BP-1 一节给三条结果：

| 列 | 内容 |
|---|---|
| 当前规则结果 | `[{tune,clarity,more,slight},{tune,loudness,less,slight}]` |
| 当前规则的物理写入 | `eq.band5.gain +1`、`eq.band6.gain +1`；`comp.MakeUpGain 0.0 → 0.0（clamped；无变化，不写入）` |
| 正确 L1 的物理写入 | 上述两条 **+** `enc.OnOff 0 → 1`、`enc.Level 0 → 1`；其余 68 项相等 |

**预期**
第二个 op 应是 `{"kind":"tune","target":"noiseFloor","direction":"less","strength":"slight"}`，
展开成 `enc.Level +1` 与 `enc.OnOff := 1`。这与任务书 §4 给的合法 plan 示例逐字一致。

**位置**
- `tools/voice/parser.py:187` 起的词表装配（`底声` / `风扇` 落入 `loudness` 而不是 `noiseFloor`）
- `tools/voice/contract/kb.ts`：`loudness` 的 `writable` 只有 `comp.MakeUpGain`，
  `noiseFloor` 的 `writable` 才是 `enc.Level` / `enc.OnOff`
- `tools/voice/contract/canonicalize.ts:52`（`TUNE_TARGETS` 顺序）与 `:631` 的 `tune` 分支

**处理状态**：`open`（规则侧）+ `covered-by-recipe`（产品侧有 `fanNoise` 配方，但它只处理降噪，
不处理"人声靠前"的第二个诉求）。二期把这句当**双模块正例**入库，不拿规则结果当标签。

**最小修正规格**
1. `lexicon.entries` 里 `风扇|空调|底声|底噪|空调声` 一组的主方向必须是 `noiseFloor`；
   `kb.ts` 的 `noiseFloor.aliases` 增加 `底声`、`底噪`、`风扇声`、`空调声`。
2. 句中出现 `也|还|顺便|同时` 且两侧各有一个可识别目标时，禁止把整句合成单目标；
   `_COMMAND_JOIN` 之外再收 `也`、`还`（仅在两侧都能独立解析成目标时切分）。
3. `loudness.less` 在 `comp.MakeUpGain == 0` 时应回 `unchanged` 并说明"已经在最低，
   这一项不写入"，而不是给一条夹紧到原值的动作。

**回归用例**（二期开发集已含同型题，见 `review/dev/D-*`）
- 正例：`人声稍靠前一点，风扇底声也轻一点` → 2 ops，物理写入 4 项
- 反例：`人声稍靠前一点就行，风扇不用管` → 1 op，不得出现 `enc.*`
- 反例：`声音有点小` → 1 op `loudness.more`，在 `MakeUpGain == 0` 时允许写
- 边界：`底声已经很干净了，人声再靠前一点` → 1 op，不得出现 `noiseFloor`

---

## CG-2 一句四个绝对目标被当成「这个段要设哪个数值」追问

**现象**（任务书 §1 断点 2）
原话 `第4段类型设为2，频点改成3200赫兹，Q设为0.9，增益加到1.5分贝`，规则层返回
`{"status":"clarify","question":"请说明这个均衡段要设为哪个数值"}`，零写入。

**根因**
`parser.py:1078 _parse_addressed` 用 `lexicon.band_param` 命中 `第4段` 后，把**整句**里
段号之后的数字全收进 `picked`（`parser.py:1088`）；`len(picked) > 1` 就直接追问
（`parser.py:1092-1093`）。它只记「段号」，不记「每个数字前面最近的那个字段词」，
所以 2 / 3200 / 0.9 / 1.5 四个数与 type / freq / q / gain 的对应关系被丢掉了。

**复现**：同上脚本，`audit/breakpoints.md` 的 BP-2 一节。

**预期**：四个独立 `set` 在同一轮产生第 4 段四项写入。
手工给出正确 L1 后执行器实测（`audit/breakpoints.json` 的 `BP-2.executor`）：

| 字段 | 起点 | 写入（绝对值） | 差分 |
|---|---:|---:|---:|
| `eq.band4.type` | 0 | 2 | +2 |
| `eq.band4.freq` | 250 Hz | 3200 Hz | +2950 |
| `eq.band4.q` | 0.7 | 0.9 | +0.2 |
| `eq.band4.gain` | 0 dB | 1.5 dB | +1.5 |

> 口径提醒：任务书里写的「工程量依次为 2、3200、0.9、1.5」是**绝对值**，不是差分。
> 二期所有 `expect.delta` 一律是差分，`writes` 一律是绝对值，报告里两列都出，避免读者混用。

**位置**：`tools/voice/parser.py:1078-1113`（`_parse_addressed`）；字段窗口函数
`parser.py:707 _field_in_window`（10 字符窗口，但只在段号后开一个窗口，不与数字配对）。

**处理状态**：`open`。二期把这句当**B 包四字段正例**入库，标签按上面的绝对值得出，
但**标注来源记 `contract-gap`**：规则层现在做不到，模型能做到才有价值。

**最小修正规格**
1. 把「段号 → 数字」的配对改成「段号 → (字段词, 数字) 列表」：
   对 `core` 做一次 `(字段词|数字)` 的线性扫描，字段词出现后紧跟的第一个数字归它。
2. 一个 clause 里同一段号出现 N 组 `(field, value)` 时，产出 N 条 `set`，不再追问。
3. 追问条件收窄为：数字**多于**字段词（有数字无法归属），而不是「数字多于 1 个」。
4. `eq.band4.type` 的值域必须校验 0–4，且当值不在域内时 `clarify`，不得夹紧。

**回归用例**
- 正例：本句 → 4 条 `set`，写入如上行表
- 正例：`第5段 Q 设到 1.2，增益压 2 分贝` → 2 条 `set`（q=1.2、gain=−2）
- 追问：`第4段调 2 和 3` → 数字比字段词多，仍追问
- 边界：`第4段类型设为7` → 类型值域 0–4，追问或拒绝，**不得**夹紧成 4
- 反例：`第4段类型改成高架` → 走 CG-4，不是 CG-2

---

## CG-3 枚举说法（高架/低架/峰值/低通/高通）没有接地路径

**现象**（任务书 §1 断点 3）
原话 `第4段换高架`：规则层给出 `{"kind":"eq","band":4,"field":"gain","direction":"more","strength":"medium"}`
（`say = 把第四段增益提一提`），物理写入 `eq.band4.gain −1 → 1`（`eq.band4.type` 保持 0）。
即使手工直接给正确的 `{"kind":"set","param":"eq.band4.type","value":2}`，执行器也返回
`danger=[{"param":"eq.band4.type","reason":"ungrounded-number"}]`，本轮零写入。

**根因两层**
1. **规则层没有类型词表**：`_FIELD_TOKENS`（`parser.py:64-73`）只收 `增益/频率/频点/q值/带宽/宽度`，
   没有「类型」；`_field_of(...)` 与 `_field_in_window(...)` 都返回 `None`，于是回落到默认
   `field="gain"`（`parser.py:1087`），方向取默认 `more`（`parser.py:1107`）。
2. **执行器的数字接地只认阿拉伯数字**：`canonicalize.ts:415 numberGrounded()` 与
   `:437 groundedParamValue()` 全部基于「原话里能否找到这个数值」，`set` 的入口在
   `:693-705` 直接把不接地的 op 丢成 `ungrounded-number`。**"高架"→2 这条确定性映射不存在。**

**复现**：同上脚本，`audit/breakpoints.md` 的 BP-3 一节（含「直接给正确 L1」的 danger）。

**预期**：`第4段换高架` → `[{"kind":"set","param":"eq.band4.type","value":2}]`，
只改类型不改增益；类型从有增益切换到通滤波时，关联的 `gain` 归零。

**位置**：`tools/voice/parser.py:64`、`:707`、`:1087`；`tools/voice/contract/canonicalize.ts:415`、`:437`、`:701`

**处理状态**：`open`。二期**不**产「靠猜类型编号」的样本；`高架/低架/峰值/低通/高通` 全部
进 `quarantine` 或改写成带数字的合法说法（`第4段类型设为2`）。

**最小修正规格**
1. 新增一张**类型名词表**（只放确定性映射，不做同义扩展）：
   `峰值→0`、`低架→1`、`高架→2`、`低通→3`、`高通→4`；
   允许的说法：`峰值滤波/峰值/钟形`、`低架/低架滤波/低搁架`、`高架/高架滤波/高搁架`、
   `低通/低通滤波`、`高通/高通滤波`。
2. `canonicalize.ts` 增加 `enumGrounded(paramId, utterance)`：当 `param` 匹配 `\.type$`
   且原话里出现该值的类型名词时视为接地。**唯一允许的免数字接地就是这个白名单**；
   `offset` 仍然禁止落在 `.type` / `.mode` 上（`canonicalize.ts:701` 现有逻辑保留）。
3. **禁止**把段号当类型值（`第4段` 里的 4 不能成为 `type=4`）；测试要覆盖
   `第1段换成高通`（type=4，不得被段号 1 干扰）。
4. 类型切换到 3/4 时把 `eq.bandN.gain` 归零（`src/renderer/src/eq/types.ts#bandHasGain`
   已经是这个语义，执行器与渲染端要一致）。

**回归用例**
- 正例：`第4段换高架` → 只写 `eq.band4.type = 2`
- 正例：`第1段换成高通` → 只写 `eq.band1.type = 4`（段号 1 不参与）
- 正例：`第六段改成低架` → `eq.band6.type = 1`
- 反例：`第4段换高架，增益加 2` → 两条 op，类型切换后 gain 以**切换后**的类型为准
- 反例：`把高架收一点`（没段号）→ 追问段号，不得猜

---

## CG-4 `eq` 动作没有 `field: "type"`，类型只能走 `set`

**现象**：`schema/voice-plan.schema.json` 的 `eq` 分支 `field` 枚举是 `gain|q|freq`；
`canonicalize.ts:316-319` 同样只接受三者；`rules.ts:285 eqDeltaTableKey()` 对 `type` 直接 `bug()`。
所以「把第 4 段换成高架 / 类型再往上一档」这类**相对**说法在 L1 里无处表达。

**预期**：类型是离散枚举，**不应**有相对动作。正确做法是把「换高架」翻成绝对的
`set eq.band4.type=2`（CG-3），而不是加 `field: "type"` + `direction`。

**处理状态**：`covered-by-recipe`（不改契约）。二期所有类型题都用 `set` 表达，
并在 `forbid` 里写明「禁止 `eq.field=type`、禁止按邻近编号猜类型」。

---

## CG-5 按 `centerHz` 选段看不见用户自定义后的频点

**现象**：同一句 `3.2 k 附近削一点`（`{"kind":"eq","centerHz":3200,...,"field":"gain"}`）
在两种不同曲线状态下选中**同一个段**：

| 起点 | 用户实际想要的段 | 执行器选中 |
|---|---|---|
| A 默认曲线（band5=1000、band6=4000） | 第 6 段 | `eq.band6.gain` |
| B 自定义曲线（band5=3200、band6=6000） | **第 5 段**（用户曲线里 3200 Hz 就在这一段） | `eq.band6.gain` |

**复现**
```powershell
node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON `
  --import ./tools/voice/register-loader.mjs `
  "tools/voice/语料补充计划/二期交付/tools/fixtures/eq-band-selection.mjs"
```
输出 `conclusion = 同一句在两个不同曲线状态下选中同一段：选段只看静态 BANDS 表，看不见用户自定义后的频点。`

**根因**：`tools/voice/contract/rules.ts:343 bandForCenterHz()` 与 `:323 nearestBandOf()`
只读 `DOC.bands`（来自 `schema/targets.json` 的静态频点），`planToCommand` 在
`canonicalize.ts:646` 调用它时**没有把 `state` 里的 `eq.bandN.freq` 传进去**。
而 `currentValueOf()`（`canonicalize.ts:182`）明明拿得到当前频点。

**预期**：选段应优先看用户在设备上的当前频点；静态表只作退化兜底。

**处理状态**：`candidate`。二期**不**产依赖自动选段的训练样本（否则标签会依赖训练侧
才有的一条静态表，违反任务书 §3B「训练器和真实推理入口必须给模型同一状态表示」）。
所有 `centerHz` 题一律显式给 `band`，或进 `contract-gaps`。

**最小修正规格**
1. `bandForCenterHz(centerHz, state?)`：给了 `state` 就按
   `state.params['eq.bandN.freq']` 计算对数距离，取最近的**峰值段**（跳过 kind 为 hpf/lpf 的段）。
2. 若最近段与「当前曲线里该频点所在的段」不一致，返回 `needs-clarify` 并问段号。
3. 训练侧序列化 `state` 时必须带 `eq.bandN.freq`（现在的 `sft/train.jsonl` 已经带了，
   但推理入口要先确认真的传进 `planToCommand`）。

**回归用例**
- 正例 A：默认曲线 `3.2 k 削一点` → band 6
- 正例 B：频点已交换（band5=3200）→ band **5**
- 反例：`200 Hz 收一点` 且 band4 已被用户移到 800 Hz → 追问，不得落到 band4

---

## CG-6 `clarity` 固定展开到第 5、6 段，同样的单动作标签扩十倍也不会变

**现象**：`kb.ts:353` 的 `clarity` 只有 `writable: ['eq.band5.gain','eq.band6.gain']`
（`more: band5 +1/+2/+3、band6 +1/+1.5/+2`）。一句「人声不够靠前」无论是谁说的、
当前曲线是什么样，都只动这两段。一期 114,000 条单动作里有 30,000 条是这一族。

**预期**：这条固定映射本身**不一定是错的**（它是产品选的默认起点），但它必须与
「按当前曲线选段」的能力分开评估（任务书 §3B 首段）。二期的做法：
- 单动作 `clarity.more/slight` 继续作为**单项对照**入库；
- 另建一档「曲线不同、要求相同」的题，标签给 `eq` 相对动作 + 显式段号，
  而不是 `tune clarity`。

**处理状态**：`covered-by-recipe`（保留映射，另建对照）。

---

## CG-7 系统提示写「通常只写 1 个」，与二期的多动作目标直接冲突

**现象**：`prompts/system.zh.txt:11` 原文 `"ops"：动作数组，**通常只写 1 个**`；
`:25-26` 又写「一句话只抱怨一件事就给 1 个动作…只有明确要求多个独立调整才给多个动作，最多 4 个」。
一期实测：120,000 条里 2–4 动作 **0 条**，`data/train.jsonl` 的 4,549 条历史数据有 120 条双动作、
62 条三动作，首轮试训 2,500 条只剩 **9 条**双动作（`snapshot/freeze.md` 的「首轮试训数据」）。

**预期**：候选提示改为「按**必要目标**选择 1–4 个动作；用户说了几件独立的事就写几个动作，
并集必须覆盖全部独立诉求」，同时保留单项约束（不要为了凑数拆同义动作）。

**处理状态**：`candidate`。候选提示落盘在 `config/candidate-system.zh.txt`，
**不改** `prompts/system.zh.txt`。对照实验见 `config/prompt-ablation.md`（未跑模型，「待验证」）。

---

## CG-8 超过 4 项时静默截断 / 直接追问，没有「分步处理」分支

**现象**：`parser.py:883-884` 在 clause 数超过 4 时直接 `clarify("一次最多调整四项，请分开说")`；
`canonicalize.ts:390` 在 `ops.length > 4` 时抛 `E_PLAN_INVALID`。任务书 §3A 要求：
「超过 4 项时，只有语义、保护项和实际写入都匹配才能用现有配方；否则澄清优先项或提出分步处理，
**不能静默截掉后半句**」。

**预期**：>4 项时要么用一个覆盖全套的配方（`meeting` / `liveGuard`），要么 `clarify` 并说明
「先做 A、再做 B」。二期 D 包已按此入库，标签为 `clarify` 或 `recipe`，**不产截断型 `ok`**。

**处理状态**：`needs-clarify`（现状可接受，只需在提示里写清"分步"话术）。

---

## CG-9 候选配方规格：按症状自动选段（「1.25 kHz 那一小条」）

任务书 §3B 的完整试题要求：用户只给了定位证据（1.25 kHz）、方向和「旁边别跟着暗」的保护项，
**没给 Q、没给衰减量**。当前 L1 没有「让设备自己选段/选宽度」的动作，所以这道题精确设计
留在缺口集。下面是候选规格，供后续实现与评审。

```jsonc
{
  "id": "autoNarrowCut",
  "nameZh": "自动窄带收敛",
  "适用条件": [
    "用户给了一个可定位的中心频率（数值或 '一千二百五' 这类可解析说法）",
    "方向是衰减，且原话没有给 Q / 衰减量",
    "当前曲线里存在一个可复用的峰值段：type=0，且 |band.freq - 目标Hz| / 目标Hz <= 0.5"
  ],
  "段选择": "优先复用同段；同段已被用户点名保留（保护项）时，选最近的空闲峰值段，且不越过分频点",
  "相对/绝对依据": "freq 用绝对 set（用户给了 Hz）；q 与 gain 用相对（用户没说数值）",
  "起步值（待试听）": { "q": 3.0, "gainDb": -2.0, "qRange": [1.0, 6.0] },
  "保护项": ["625 Hz", "2500 Hz", "其余六段的 type/freq/q/gain", "enc.* 与 gate.*"],
  "步进": "gain 每次 <= 2 dB；q 每次 <= 1 个档；首次写入后用 curve.ts 校验",
  "试听": "固定频率网格 20/63/250/625/1250/2500/8000/20000 Hz，比较 A/B 在 1250 Hz 的差值与两侧的差值",
  "回退": "任一保护频点的 |Δ| > 1.5 dB 即整轮回滚，改追问",
  "证据等级": "待试听"
}
```

**复算方式（等实现后）**：用 `src/renderer/src/eq/curve.ts#computeCurve` 在固定频率网格算响应，
逐题记录「前后七段 28 个字段 + 目标频点与保护频点的响应」。在规格里为每道设计题**预先**定义
曲线容差（目标频点 ≥1.5 dB、两侧 ≤0.5 dB），再允许等效方案通过。

**处理状态**：`open`（未实现）。二期 B 包把同型题标成 `set eq.bandN.freq` + 追问 Q/量，
或直接 `clarify`；**不伪造**「用户点名的两项 `set`」。

---

## CG-10 「数字接地」只认阿拉伯数字与有限的中文单位

**现象**：`canonicalize.ts:415 numberGrounded()` 先做全角→半角、`负`→`-`；
`groundedParamValue()`（`:437`）再按单位换算 `kHz/Hz/ms/秒/s/dB/分贝`。
但下列说法全部不接地：
- 中文数字：`三十二`、`一千二百五`、`四十四`
- 中文枚举：`高架`、`低通`（→ CG-3）
- 复合口语：`三点二 k`（含空格）、`一个半`、`两档半`

**处理状态**：`open`。二期**不**用中文数字造 `set` 样本；凡是要求绝对值的题，
原话一律写阿拉伯数字（并保留 `kHz/Hz/ms/dB` 单位）。中文数字题只做 `tune`/`eq` 相对动作，
或进 `quarantine`。

**最小修正规格**：在 `numberGrounded` 之前加一层 `chineseNumberToDigits()`（只处理
「零一二三四五六七八九十百千万」与「两」，且只在数值位置转换），并把 `三点二` 认成 `3.2`。
必须有单测覆盖「`三十二` 不能同时命中 `32` 和 `3`」这种歧义。

---

## CG-11 `set` 落在只读/枚举参数上的行为与 `tier` 表不一致

**现象**：`tierOfParam()`（`canonicalize.ts:175`）把 `mic.mute`/`mic.sigMute`/`hp.OnOff`
判成 `confirm`，`gain.Mic`/`gain.Hp`/`micLevel` 判成 `excluded`。但 `set` 的入口
（`:680-709`）在 `excluded` 时记 danger 后继续，完全不看 `tierOfParam`。
结果是：`set mic.mute=1` 会走 `confirm`（正确），而 `set gain.Mic=30` 在
`isParamId()` 就被判不在 72 项内（正确）。**两者路径不同但结果一致**，只是一处死代码。
一期实测 `needs-confirm` 989 条、`no-write` 6,000 条，说明这个分支在工作。

**处理状态**：`covered-by-recipe`（不改）。二期 D 包的「静音/监听需确认」题按
`tier=confirm` + `needs-confirm` 入库，`expect.delta` 为空、`writes` 为空。

---

## CG-12 「点整段」与「点单个字段」在 `set` 上的歧义

**现象**：`第4段增益加 2 分贝`（相对）与 `第4段增益设为 2 分贝`（绝对）在中文里只差一个字：
`加` vs `设为`。当前 `_OFFSET`（`parser.py:927`）与 `_ABSOLUTE`（`parser.py:922`）都能匹配，
但 `_parse_addressed` 先命中段号后走 `set` 分支（`parser.py:1091`），把 `加 2 分贝` 里的
`2` 当绝对值，于是 `第4段增益加 2 分贝` 会被理解成 `set eq.band4.gain=2`（绝对值）。

**复现**：`probe-plan` 分别喂两种 L1，差分不同：
- `offset eq.band4.gain +2`（起点 0）→ 差分 +2，写入 2.0 dB
- `set eq.band4.gain 2`（起点 0）→ 差分 +2，写入 2.0 dB ← 起点 0 时两者同值，**看不出差别**
- 起点改成 `gain=3` 后：`offset +2` → 5.0 dB；`set 2` → 2.0 dB（**这就是会错的地方**）

**处理状态**：`open`（规则层歧义）。二期 B 包对「加/减」类原话一律标 `offset`，对
「设为/改成/调成」类一律标 `set`，并且**两条都在起点非默认值的状态下出题**，
让差分真的能区分。文字层面的歧义登记在这里，不靠标签掩盖。

---

## 汇总

| 编号 | 一句话 | 状态 | 二期处置 |
|---|---|---|---|
| CG-1 | 两诉求被折成 clarity+loudness，第二个物理上没生效 | `open` / `covered-by-recipe` | 当双模块正例入库，不用规则结果 |
| CG-2 | 四个绝对目标被当「缺数值」追问 | `open` | 当 B 包四字段正例，标注来源 `contract-gap` |
| CG-3 | 枚举说法没有接地路径 | `open` | 不产猜编号的样本，进 `quarantine` 或改写成带数字 |
| CG-4 | `eq.field=type` 不允许 | `covered-by-recipe` | 类型一律 `set` |
| CG-5 | 按 `centerHz` 选段看不见自定义曲线 | `candidate` | 一律显式给 `band` |
| CG-6 | `clarity` 固定展开 5/6 段 | `covered-by-recipe` | 保留单项对照，另建曲线不同题 |
| CG-7 | 提示写「通常只写 1 个」 | `candidate` | 候选提示落 `config/`，生产不动 |
| CG-8 | >4 项静默截断/追问 | `needs-clarify` | 只产 `clarify` 或 `recipe` |
| CG-9 | 无「自动选段」动作 | `open` | 精确设计留缺口集，不伪造 `set` |
| CG-10 | 数字接地不认中文数字 | `open` | 绝对值题只用阿拉伯数字 |
| CG-11 | `set` 与 `tier` 表两条路径 | `covered-by-recipe` | 按 `confirm`/`needs-confirm` 入库 |
| CG-12 | 「加 2」与「设为 2」歧义 | `open` | 起点非默认值，让差分可区分 |

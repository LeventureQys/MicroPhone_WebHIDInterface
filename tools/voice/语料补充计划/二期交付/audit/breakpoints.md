# 三条已知断点：复现与执行结果

本文件由 `tools/repro_breakpoints.py` 生成。规则层用当前工作区的 `normalize.normalize` + `parser.preflight` + `parser.parse`；执行层用 `contract/canonicalize.ts#planToCommand`，起点为参数表 V0.4 的出厂状态。

三列口径：**当前规则结果** 是规则层直接给出的 L1；**当前规则的物理写入** 是把这份 L1 喂给执行器的真实差分；**正确 L1 的物理写入** 是手工给出期望标签后的真实差分。「写入」是绝对值，「差分」是相对起点的变化量（两者别混）。

## BP-1 两个诉求被折成一个错误的双动作

- 原话：`人声稍靠前一点，风扇底声也轻一点`
- 归一化：`人声稍靠前一点，风扇底声也轻一点`
- 任务书记载：得到清晰度增加＋响度降低，第二个动作调错对象
- **当前规则结果**：规则层命中：status=ok ops=2 [{"kind": "tune", "target": "clarity", "param": null, "direction": "more", "value": null, "field": null, "band": null}, {"kind": "tune", "target": "loudness", "param": null, "direction": "less", "value": null, "field": null, "band": null}]
- parse 原始返回：`{"v": 1, "status": "ok", "say": "把清晰、音量的地方一起调一调", "confidence": 1, "ops": [{"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"}, {"kind": "tune", "target": "loudness", "direction": "less", "strength": "slight"}]}`
- **当前规则的物理写入**：tier=`immediate` · 写入 `eq.band5.gain=1`、`eq.band6.gain=1` · 差分 `eq.band5.gain`+1、`eq.band6.gain`+1
  - `op1 tune 清晰度 more/slight：2 条动作`
  - `op2 tune 响度 less/slight：1 条动作`
  - `eq.band5.gain 0.0 → 1.0 dB`
  - `eq.band6.gain 0.0 → 1.0 dB`
  - `comp.MakeUpGain 0.0 → 0.0 dB（clamped；无变化，不写入）`
- **正确 L1 的物理写入**：tier=`immediate` outcome=`applied`
  - 写入：`enc.Level=1`、`enc.OnOff=1`、`eq.band5.gain=1`、`eq.band6.gain=1`
  - 差分：`enc.Level`+1、`enc.OnOff`+1、`eq.band5.gain`+1、`eq.band6.gain`+1
  - 预览：
    - `op1 tune 清晰度 more/slight：2 条动作`
    - `op2 tune 底噪 less/slight：2 条动作`
    - `eq.band5.gain 0.0 → 1.0 dB`
    - `eq.band6.gain 0.0 → 1.0 dB`
    - `enc.Level 0 → 1`
    - `enc.OnOff 0 → 1`
- 期望：第 5、6 段各 +1 dB，enc.OnOff=1、enc.Level=1；其余 68 项相等。

## BP-2 一句话四个绝对目标被当成“缺数值”追问

- 原话：`第4段类型设为2，频点改成3200赫兹，Q设为0.9，增益加到1.5分贝`
- 归一化：`第4段类型设为2，频点改成3200Hz，q设为0.9，增益加到1.5dB`
- 任务书记载：追问该段要设为哪个数值
- **当前规则结果**：规则层命中：status=clarify ops=0 []
- parse 原始返回：`{"v": 1, "status": "clarify", "ops": [], "question": "请说明这个均衡段要设为哪个数值", "say": "", "confidence": 0.5}`
- **当前规则的物理写入**：tier=`immediate` · 写入 （零写入） · 差分 （零差分）
  - `status=clarify：本轮不产生写入`
- **正确 L1 的物理写入**：tier=`immediate` outcome=`applied`
  - 写入：`eq.band4.type=2`、`eq.band4.freq=3200`、`eq.band4.q=0.9`、`eq.band4.gain=1.5`
  - 差分：`eq.band4.freq`+2950、`eq.band4.gain`+1.5、`eq.band4.q`+0.2、`eq.band4.type`+2
  - 预览：
    - `op1 set eq.band4.type := 2`
    - `op2 set eq.band4.freq := 3200`
    - `op3 set eq.band4.q := 0.9`
    - `op4 set eq.band4.gain := 1.5`
    - `eq.band4.type 0 → 2`
    - `eq.band4.freq 250 → 3200 Hz`
    - `eq.band4.q 0.7 → 0.9`
    - `eq.band4.gain 0.0 → 1.5 dB`
- 期望：四个独立 set 在同一轮产生第 4 段四项写入，工程量依次 2、3200、0.9、1.5。

## BP-3 枚举说法（高架）没有接地路径，被当成增益

- 原话：`第4段换高架`
- 归一化：`第4段换高架`
- 任务书记载：把第 4 段增益调高
- **当前规则结果**：规则层命中：status=ok ops=1 [{"kind": "eq", "target": null, "param": null, "direction": "more", "value": null, "field": "gain", "band": 4}]
- parse 原始返回：`{"v": 1, "status": "ok", "say": "把第四段增益提一提", "confidence": 1, "ops": [{"kind": "eq", "band": 4, "field": "gain", "direction": "more", "strength": "medium"}]}`
- **当前规则的物理写入**：tier=`immediate` · 写入 `eq.band4.gain=2` · 差分 `eq.band4.gain`+2
  - `op1 eq 第 4 段 gain more/medium`
  - `eq.band4.gain 0.0 → 2.0 dB`
- **正确 L1 的物理写入**：tier=`immediate` outcome=`unchanged`
  - 写入：（零写入）
  - 差分：（零差分）
  - 预览：
    - `op1 set eq.band4.type=2：用户原话里找不到这个数值，已丢弃（ungrounded-number）`
    - `eq.band4.type：数值未在用户原话中出现（ungrounded-number）`
- 直接给正确 L1 时的执行结果：tier=`immediate` outcome=`unchanged`
  - danger：`[{"param": "eq.band4.type", "reason": "ungrounded-number"}]`
  - 预期：因为原话里没有数字，执行器回 ungrounded-number，本轮零写入
- 期望：高架→类型 2 的确定性映射；不改第 4 段增益。

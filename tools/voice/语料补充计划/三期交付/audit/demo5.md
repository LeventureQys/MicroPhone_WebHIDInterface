# 五句演示：四层取证

四层含义：**模型直测** = 原始 GGUF（v1.0.5 包内 tone-repair，Q4_K_M）直接出 L1，不经规则；
**规则** = `parser.preflight` / `parse`；**产品路由** = 复刻 `Pipeline._dispatch` 的判定顺序；
**执行** = `planToCommand` 的实际写入与 72 项前后值。

| 题 | 原话 | 模型直测 | 规则 | 路由 | 执行差分 | 判定 |
|---|---|---|---|---|---|---|
| DEMO-1 | 房里很静，声音有点靠后，让字更清楚，别开降噪。 | tune clarity.more/slight | tune clarity.more/slight | `rule` | `{"eq.band5.gain": 1, "eq.band6.gain": 1}` | **pass** |
| DEMO-2 | 人声稍靠前一点，风扇底声也轻一点。 | tune clarity.more/slight；tune noiseFloor.less/slight | tune clarity.more/slight；tune noiseFloor.less/slight | `rule` | `{"enc.Level": 1, "enc.OnOff": 1, "eq.band5.gain": 1, "eq.band6.gain": 1}` | **pass** |
| DEMO-3 | 说话的时候风扇盖字，声音本身已经够亮了。 | tune noiseFloor.less/medium | tune noiseFloor.less/medium | `rule` | `{"enc.Level": 2, "enc.OnOff": 1}` | **pass** |
| DEMO-4 | 我扫过，1.25 kHz 那一小条特别顶，轻轻削掉，旁边别跟着暗。 | tune gate.more/slight | eq 1250Hz.gain less/slight | `rule` | `{"eq.band5.freq": 250, "eq.band5.gain": -2, "eq.band5.q": 2.3}` | **pass** |
| DEMO-5 | 想要御姐那种声音。我指的是说话稳一点、别那么薄，高音保持。 | tune compression.more/medium | eq band3.gain more/slight | `rule` | `{"eq.band3.gain": 1}` | **pass** |

## 逐句细节

### DEMO-1 房里很静，声音有点靠后，让字更清楚，别开降噪。

- 模型直测：tune clarity.more/slight
- 规则：tune clarity.more/slight
- 产品路由：`rule` → tune clarity.more/slight
- 执行：变动 2 项、保持 70 项；差分 `{"eq.band5.gain": 1, "eq.band6.gain": 1}`
- 判定：**pass**

### DEMO-2 人声稍靠前一点，风扇底声也轻一点。

- 模型直测：tune clarity.more/slight；tune noiseFloor.less/slight
- 规则：tune clarity.more/slight；tune noiseFloor.less/slight
- 产品路由：`rule` → tune clarity.more/slight；tune noiseFloor.less/slight
- 执行：变动 4 项、保持 68 项；差分 `{"enc.Level": 1, "enc.OnOff": 1, "eq.band5.gain": 1, "eq.band6.gain": 1}`
- 判定：**pass**

### DEMO-3 说话的时候风扇盖字，声音本身已经够亮了。

- 模型直测：tune noiseFloor.less/medium
- 规则：tune noiseFloor.less/medium
- 产品路由：`rule` → tune noiseFloor.less/medium
- 执行：变动 2 项、保持 70 项；差分 `{"enc.Level": 2, "enc.OnOff": 1}`
- 判定：**pass**

### DEMO-4 我扫过，1.25 kHz 那一小条特别顶，轻轻削掉，旁边别跟着暗。

- 模型直测：tune gate.more/slight
- 规则：eq 1250Hz.gain less/slight
- 产品路由：`rule` → eq 1250Hz.gain less/slight
- 执行：变动 3 项、保持 69 项；差分 `{"eq.band5.freq": 250, "eq.band5.gain": -2, "eq.band5.q": 2.3}`
- 判定：**pass**

### DEMO-5 想要御姐那种声音。我指的是说话稳一点、别那么薄，高音保持。

- 模型直测：tune compression.more/medium
- 规则：eq band3.gain more/slight
- 产品路由：`rule` → eq band3.gain more/slight
- 执行：变动 1 项、保持 71 项；差分 `{"eq.band3.gain": 1}`
- 判定：**pass**

## 小结

五句里 **5/5** 达成（判定口径见每句的期望）。

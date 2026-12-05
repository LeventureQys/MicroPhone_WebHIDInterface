# 十个失败例分析（M2 模型直测，240 开发题）

未满足约束 **65/240**。按「金标目标 → 模型给的目标」归类：

| 金标目标 | 模型给的目标 | 条数 |
|---|---|---:|
| ('None',) | () | 25 |
| ('clarity', 'noiseFloor') | ('compression', 'noiseFloor') | 11 |
| () | () | 3 |
| ('warmth',) | () | 3 |
| ('lowEnd',) | ('lowEnd',) | 3 |
| ('brightness',) | () | 2 |
| ('clarity',) | () | 2 |
| ('None', 'compression') | () | 2 |
| ('None',) | ('clarity', 'warmth') | 2 |
| ('muddiness',) | () | 2 |

## 逐例（前 10）

### A-train-00002-04

- 原话：窗外的嗡嗡声没停过，降噪再往上走一点，想让人声轻轻顶出来，别动门控。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "medium"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "slight"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "medium"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00007-04

- 原话：空调一直吹着，环境声微微小一点；想让人声微微顶出来。
- 模型：`[{"kind": "tune", "target": "compression", "direction": "more", "strength": "slight"}, {"kind": "tune", "target": "loudness", "direction": "more", "strength": "slight"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "slight"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00008-03

- 原话：这场直播，风扇一直在转，把底噪收一收，字头稍微实一点，别动门控。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "medium"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "slight"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "medium"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00010-03

- 原话：这场直播，空调一直吹着，底噪听着烦，处理一下，字头明显实一点，别动门控。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "medium"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "medium"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "medium"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "medium"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00013-03

- 原话：排气扇声音明显，把底噪大幅收一收，字头再实一点，压缩不用碰。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "medium"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "medium"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00014-03

- 原话：这场直播，空调底声不小，底噪彻底压一压，把人声轻轻提上来，压缩不用碰。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "slight"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00018-04

- 原话：排气扇声音明显，底噪尽量压一压；把人声明显提上来。
- 模型：`[{"kind": "tune", "target": "compression", "direction": "more", "strength": "strong"}, {"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "medium"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00019-03

- 原话：网课这边，排气扇声音明显，底噪略微压一压，想让人声微微顶出来，压缩不用碰。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "slight"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "slight"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "slight"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00020-03

- 原话：这场直播，桌扇在旁边转，底噪彻底压一压；字头实一点，低音别动。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "more", "strength": "strong"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "medium"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "medium"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

### A-train-00020-04

- 原话：这场直播，桌扇在旁边转，底噪彻底压一压；字头明显实一点，低音别动。
- 模型：`[{"kind": "tune", "target": "noiseFloor", "direction": "more", "strength": "strong"}, {"kind": "tune", "target": "compression", "direction": "more", "strength": "strong"}]`
- 金标：`[{"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "strong"}, {"kind": "tune", "target": "clarity", "direction": "more", "strength": "medium"}]`
- 判据：status_ok=True 必需模块=False 禁改=True；必需 ['环境降噪', '七段 EQ']；禁改 ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*']

## 归因与处置

1. **clarity 被压成 compression / loudness**：「字头实一点」「人声顶出来」「人声提上来」「人声往前」在 A 包被答成 `compression.more` 或 `loudness.more`。查词表这些说法属 `clarity.more`（`aliases` 里就有「声音再实一点」「人声靠前」），所以是**训练分布不足**，不是标签错——不重标旧行。
2. **noiseFloor 方向反**：「底噪彻底压一压」「环境声尽量小一点」偶发答成 `noiseFloor.more`。词表里 `more` 的典型词是「让环境声进来 / 别降那么狠」，与「压一压」只差几个字，模型没抓住决定方向的那个词。
3. **处置（按根因补数据，不改路由）**：`tools/gen/contrast.mjs` 生成 132 条最小对比对（实测可用 120 条），同一句式只换决定方向的词、两侧都入训、同初态。目标是让模型学「决定方向的词」而不是句式。

> 这一轮**没有**动提示与路由：五个失败例里没有一条是「规则抢答」，都发生在规则未命中、交给模型的那部分。

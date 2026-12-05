# 数据分布实测（任务书 §五）

训练 3632 · 开发 240 · 封存 240

| 要求 | 门槛 | 实测 | 结论 |
|---|---|---|---|
| train-no-module-word | ≥55% | 62.1%（2255/3632） | ✅ |
| A-noise-dynamics | ≥200 | 627 | ✅ |
| B-no-explicit-values | ≥500（900 条 B 里） | 25（并入补足批次后 505） | ❌ |
| B-multi-eq-fields | ≥200 | 302 | ✅ |
| C-six-families-12-seeds | 6 个族，每族 ≥12 个独立种子 | 6 个族，达标族 6 | ✅ |
| dev-counterfactual | 每包 ≥40 组（5 包） | 238 组 / 5 包，最少一包 46 | ✅ |
| sealed-counterfactual | 每包 ≥40 组（5 包） | 240 组 / 5 包，最少一包 48 | ✅ |

## 口径

- **train-no-module-word**：原话里不出现降噪/压缩/门控/均衡/EQ/阈值/增益等模块名
- **A-noise-dynamics**：A 包原话里出现具体噪声源或动态症状（风扇/空调/底噪/盖字/忽大忽小/句尾掉…）
- **B-no-explicit-values**：B 包的 L1 里没有 set/offset（用户没说具体数值，只描述症状）。`sft/train-b-symptom.jsonl` 是已生成但**未并入本轮 M3 语料**的补足批次，「并入后」= 现有 + 该批次
- **B-multi-eq-fields**：实测差分同时动到 ≥2 个 EQ 字段（如 freq+gain 或 gain+q）
- **C-six-families-12-seeds**：族内独立种子数（seed_id）≥12
  - 明细：`{"C-ASR最小对照": 48, "C-六个必验词": 203, "C-场景表达": 157, "C-角色声线其余": 112, "C-跨卡组合约束": 70, "C-音质质感": 160}`
- **dev-counterfactual**：带成对反事实标注的用例数：同族同初态但决定性条件不同的真实兄弟（counterpart_id），找不到真实兄弟时给出确定性翻转说明（counterfactual）
  - 明细：`{"A": {"annotated": 48, "real_pair": 0, "rows": 48}, "B": {"annotated": 48, "real_pair": 0, "rows": 48}, "C": {"annotated": 48, "real_pair": 48, "rows": 48}, "D-exact": {"annotated": 48, "real_pair": 42, "rows": 48}, "E-protect": {"annotated": 46, "real_pair": 13, "rows": 48}}`
- **sealed-counterfactual**：带成对反事实标注的用例数：同族同初态但决定性条件不同的真实兄弟（counterpart_id），找不到真实兄弟时给出确定性翻转说明（counterfactual）
  - 明细：`{"A": {"annotated": 48, "real_pair": 0, "rows": 48}, "B": {"annotated": 48, "real_pair": 0, "rows": 48}, "C": {"annotated": 48, "real_pair": 48, "rows": 48}, "D-exact": {"annotated": 48, "real_pair": 39, "rows": 48}, "E-protect": {"annotated": 48, "real_pair": 19, "rows": 48}}`

## 未达标项与原因

- **B-no-explicit-values**：需要 ≥500（900 条 B 里），实测 25。本轮数据由二期清洗而来，规模与族分布受二期成品限制；补足属于重新命题，未在本轮展开（见验收报告「未完成」）。

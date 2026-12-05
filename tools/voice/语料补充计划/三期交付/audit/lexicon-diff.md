# 词表方向修正：核验记录

目标文件：`tools/voice/lexicons/zh.json`（**由 `contract/kb.ts` 生成**，不手改）

## 改了哪里

修正落在契约源 `tools/voice/contract/kb.ts` 的四个维度上（`aliases` / `directionWord`），
再 `emit.mjs` 重新生成词表；`emit.mjs --check` 必须 4 个生成物全部 ok。

| 条目 | 词 | 应存在 | 实际 | 结论 |
|---|---|---|---|---|
| `warmth.more` | 薄 | 是 | 是 | ✅ |
| `warmth.more` | 单薄 | 是 | 是 | ✅ |
| `warmth.more` | 别那么薄 | 是 | 是 | ✅ |
| `warmth.more` | 干 | 是 | 是 | ✅ |
| `warmth.less` | 薄 | 否 | 否 | ✅ |
| `warmth.less` | 单薄 | 否 | 否 | ✅ |
| `warmth.less` | 干 | 否 | 否 | ✅ |
| `clarity.more` | 发虚 | 是 | 是 | ✅ |
| `clarity.more` | 不清楚 | 是 | 是 | ✅ |
| `clarity.more` | 人声太靠后 | 是 | 是 | ✅ |
| `clarity.less` | 人声太靠前 | 是 | 是 | ✅ |
| `clarity.less` | 太突出 | 是 | 是 | ✅ |
| `clarity.less` | 太顶 | 是 | 是 | ✅ |
| `noiseFloor.less` | 风扇底声 | 是 | 是 | ✅ |
| `noiseFloor.less` | 底声 | 是 | 是 | ✅ |
| `noiseFloor.less` | 风扇盖字 | 是 | 是 | ✅ |
| `noiseFloor.less` | 盖字 | 是 | 是 | ✅ |
| `loudness.less` | 轻一点 | 否 | 否 | ✅ |

## 方向口径

形容词描述**当前状态**，动作方向指向**消除该状态**：

- 缺陷类（薄／单薄／干／发虚／不清楚／人声太靠后）→ 增加对应属性
- 过量类（闷／刺／糊／太靠前／太突出）→ 减少对应属性
- 只有用户明确要「更冷／更薄」时才走 `warmth.less`

核验结果：**全部通过**

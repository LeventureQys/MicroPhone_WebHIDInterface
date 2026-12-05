# 候选提示词（只做候选，不动生产）

三维：
- 生产：`tools/voice/prompts/system.zh.txt`，7,241 B，sha256 `4dd7e085ef33b3ebd936c458214af891a50965c239d2c605372d72ed6c432064`
  ——与 `data/manifest.json` 里 `student.trainingInputs.systemPromptSha256` **逐字节相同**，说明生产提示词自训练以来没被动过。
  （`git status` 会显示它相对 HEAD 是 modified，那是**二期之前**就存在的未提交改动；本轮以**哈希**为准，不靠 git 状态判断。）
- 候选：`tools/voice/prompts/candidate/system.zh.v3cand.txt`，8,946 B，sha256 `c919f9fff1a2fa95c24aecbf1d8c3b382c0570323b84a601049467eca7668d25`
- 切换方式：环境变量 `MICSTUDIO_SYSTEM_PROMPT=<候选路径>`；不设就还是生产文件（`pipeline.py` 的 `prepare_llm` 新增，默认行为不变）。

## 为什么改这四处

每一条都对应**实测**的失败样例，不是为了"写得更全"：

| # | 改动 | 对应的实测失败 | 证据 |
|---|---|---|---|
| 1 | 补"用户点名保留的项一律不入 ops"，并把「加厚」改成 `eq band3` 而不是 `warmth` | DEMO-5 的模型输出带 `brightness.more`，而用户说了「高音保持」；`warmth.more` 会连带把第 7 段降下来，也违反保留 | `audit/demo5.md`、M2 权重实测；这条现在由执行器守卫兜住（§4.4），但提示里本来就该说清 |
| 2 | 报具体频点 + "一小条/窄峰/有个尖" → 用 `eq centerHz`，**不要猜 band** | DEMO-4 在 pilot2 里被答成 `brightness.less + clarity.less`，完全没落到 1.25 kHz | `audit/experiments.jsonl` 的 E-2、`audit/demo5.md` |
| 3 | 角色词只是形容词；只有"只问音高/年龄/性别/原理"才拒答 | DEMO-5 在 M1/M2 都被答成 `unsupported`（把可调的厚度当成能力边界）；pilot3 又变成乱调 | `audit/ten-failures.md`、`audit/score.md` |
| 4 | 「盖住字/遮住字」= 掩蔽 → `noiseFloor less` | DEMO-3 在 M2 权重里答成 `noiseFloor.more`（方向反） | `audit/demo5.md` |

另外两处小改：

- `say` 在**两个及以上动作**时压到 12 字：实测四动作答案 94–96 token 而推理预算是 96，余量为零（验收报告里的"另一处硬缺口"）。压 `say` 是唯一不缩短 ops 的省 token 办法。
- 没有引入任何新字段、新 ops 形态、新枚举——候选提示词**只改判据与措辞**，所以它产出的 L1 仍然被同一份 schema 与执行器接受。

## 怎么用（本轮没跑，下一轮跑）

```powershell
# 起服务（与生产同一份配置）
$env:MICSTUDIO_SYSTEM_PROMPT = 'tools/voice/prompts/candidate/system.zh.v3cand.txt'
# 跑五句 + 240 开发集，之后 unset 就回到生产
Remove-Item Env:MICSTUDIO_SYSTEM_PROMPT
```

对照方式与 M1/M2/M3 一致：同一份 240 开发集、同一套契约、只换提示词，
用 `score.py` 出"模型直测满足率"，再用五句演示看具体动作。

## 一个必须写明的风险

M2/M3 的权重是在**生产提示词**上训练的。换候选提示词之后，模型面对的是没训过的分布，
指标可能**下降**——这不是候选提示词变差，而是权重与提示词不匹配。
真要评估提示词，得用同一批权重分别跑两版提示词（这一步可以随时做，不需要重训）；
要**采用**候选提示词，则需要下一轮训练就在候选提示词上做。

本轮没有跑这个对照，所以候选提示词**没有任何指标**，只是可执行的候选。

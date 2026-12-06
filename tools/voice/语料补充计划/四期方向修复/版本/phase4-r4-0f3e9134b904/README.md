# 小唐四期 r4 方向语料

phase4-r4-0f3e9134b904 继承 r3 的 A–F。训练 144,000 条，开发 3,600 条，同作者回归预留 1,800 条。
训练投影在 `sft/`，逐行审校证据在 `review/`、`dev/` 和 `sealed/`。
本地候选训练的数据验收已通过。正式独立盲测、独立语义审校与产品发布回归仍待完成。

从仓库根目录运行以下命令。需要 Python 3.12 和 Node.js 24。

```bash
area='tools/voice/语料补充计划/四期方向修复'
python "$area/工具/打包.py" --unpack "$area/版本/phase4-r3"
python "$area/工具/打包.py" --unpack "$area/版本/phase4-r4-0f3e9134b904"
python "$area/返修工具/交付.py" verify "$area/版本/phase4-r4-0f3e9134b904" "$area/临时/phase4-r4-0f3e9134b904-recheck"
```

退出码 0 表示通过。查看 `复验结果.json`、`长度复核.json` 与 `audit/` 的独立检查、覆盖、迁移和规则分流记录。
旧 LoRA 检查点对应旧语料顺序。新候选从 M4 新起训练，继续使用旧检查点前应核对该次运行和数据哈希。

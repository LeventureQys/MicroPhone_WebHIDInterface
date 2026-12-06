"""核对同一个候选的全量验收报告，在新目录冻结可复现的交付。"""
import argparse
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from 交付 import AREA, PARTS, hashfile, read_json, verify_hashes, write_manifest
from 打包 import pack


REPORTS = {
    "复验结果.json": "复验结果.json",
    "delivery.json": "audit/independent-delivery.json",
    "effects.json": "audit/independent-effects.json",
    "长度复核.json": "长度复核.json",
    "routes.json": "audit/workspace-routes.json",
}


def freeze(candidate, results, versions):
    manifest_path = candidate / "manifest.json"
    candidate_id = hashfile(manifest_path)
    manifest = read_json(manifest_path)
    bad = verify_hashes(candidate, manifest["files"])
    if bad:
        raise ValueError(f"候选文件哈希不符：{bad}")
    reports = {name: read_json(results / name) for name in REPORTS}
    if any(report["candidateManifestSHA256"] != candidate_id for report in reports.values()):
        raise ValueError("验收报告与候选清单不匹配")
    counts = manifest["counts"]
    expected = {"train": 144000, "dev": 3600, "test": 1800}
    observed = reports["复验结果.json"]
    checked = reports["delivery.json"]
    effects = reports["effects.json"]["splits"]
    length = reports["长度复核.json"]
    routes = reports["routes.json"]
    if counts != expected or counts != observed["counts"] or observed["idCount"] != sum(expected.values()):
        raise ValueError("语料配额未闭合")
    if observed["errors"] or checked["errors"] or any(checked["G1sharedCoreByObjectDirection"].values()):
        raise ValueError("交付或独立复验存在失败")
    for zone, audited_zone, length_zone in (("train", "train", "train"), ("dev", "dev", "holdout"),
                                            ("test", "reserved", "reserved")):
        if checked["splits"][audited_zone]["rows"] != expected[zone] or length["stats"][length_zone]["rows"] != expected[zone]:
            raise ValueError(f"验收覆盖不完整：{zone}")
        if any(effects[audited_zone][key] for key in (
            "targetBandReversedOrSilent", "midbandDominates", "deepBassReversed", "failedConfirm"
        )):
            raise ValueError(f"独立频响或确认验收失败：{zone}")
        if not effects[audited_zone]["curves"] or not effects[audited_zone]["confirms"]:
            raise ValueError(f"独立频响或确认未执行：{zone}")
        if length["stats"][length_zone]["over3072"] or sum(routes["splits"][zone]["routes"].values()) != counts[zone]:
            raise ValueError(f"序列超长或前置规则覆盖不完整：{zone}")
    version = f"phase4-r4-{candidate_id[:12]}"
    target = versions / version
    if target.exists():
        raise ValueError(f"已存在冻结版本：{target}")
    versions.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".r4-freeze-", dir=versions) as staging:
        work = Path(staging) / "output"
        shutil.copytree(candidate, work)
        for name, relative in REPORTS.items():
            shutil.copyfile(results / name, work / relative)
        for name in ("leakage.json", "mutations.json"):
            shutil.copyfile(results / name, work / "audit" / name)
        for name in ("semantic-questions.jsonl", "routes-live.json", "author-spotcheck.json"):
            if (results / name).is_file():
                shutil.copyfile(results / name, work / "audit" / name)
        (work / "README.md").write_text(version_readme(version), encoding="utf8")
        pack(work)
        manifest.update(version=version, candidateManifestSHA256=candidate_id, trainingReady=True, publishReady=False,
                        independentReviewCompleted=0, independentBlindQuestions=0, independentBlindAuthorship=False,
                        knownGaps=["独立语义审校 0/7,200；同作者预留 1,800 条",
                                   "独立盲测 0/5,400；须由独立评测侧命题",
                                   "产品前置规则及虚拟设备端到端发布回归仍需处理"])
        write_manifest(work, manifest)
        work.rename(target)
    return target


def version_readme(version):
    return f"""# 小唐四期 r4 方向语料

{version} 继承 r3 的 A–F。训练 144,000 条，开发 3,600 条，同作者回归预留 1,800 条。
训练投影在 `sft/`，逐行审校证据在 `review/`、`dev/` 和 `sealed/`。
本地候选训练的数据验收已通过。正式独立盲测、独立语义审校与产品发布回归仍待完成。

从仓库根目录运行以下命令。需要 Python 3.12 和 Node.js 24。

```bash
area='tools/voice/语料补充计划/四期方向修复'
python "$area/工具/打包.py" --unpack "$area/版本/phase4-r3"
python "$area/工具/打包.py" --unpack "$area/版本/{version}"
python "$area/返修工具/交付.py" verify "$area/版本/{version}" "$area/临时/{version}-recheck"
```

退出码 0 表示通过。查看 `复验结果.json`、`长度复核.json` 与 `audit/` 的独立检查、覆盖、迁移和规则分流记录。
旧 LoRA 检查点对应旧语料顺序。新候选从 M4 新起训练，继续使用旧检查点前应核对该次运行和数据哈希。
"""


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("candidate", type=Path)
    parser.add_argument("results", type=Path)
    args = parser.parse_args()
    print(freeze(args.candidate, args.results, AREA / "版本"))

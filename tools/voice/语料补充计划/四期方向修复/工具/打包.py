"""把超大的冻结 JSONL 打成 gzip 分片，或从分片还原原文件。

仓库里第二个 100 MB 以上的文件会被 GitHub 直接拒收，所以沿用本仓已有约定：
`<name>.parts/part-NNN.jsonl.gz` + 一份逐片清单。原文件本身留本地不提交。

用法（从仓库根目录）：
  python 打包.py --pack   <版本目录>     # 生成分片与 parts.json，并逐片回读校验
  python 打包.py --unpack <版本目录>     # 从分片还原原文件，并核对 parts.json 里的哈希
"""
import gzip
import hashlib
import json
import sys
from pathlib import Path

# 只给超过 40 MB 的三份打片：分片后每片约 1–3 MB，还原后哈希必须与原始一致。
TARGETS = ("sft/train.jsonl", "review/train.jsonl", "audit/expected.jsonl")
PART_BYTES = 32 << 20  # 未压缩 32 MB/片


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def pack(version):
    manifest_path = version / "parts.json"
    manifest = {}
    for name in TARGETS:
        source = version / name
        if not source.exists():
            raise SystemExit(f"缺少 {source}")
        parts_dir = source.with_suffix(source.suffix + ".parts")
        parts_dir.mkdir(parents=True, exist_ok=True)
        for stale in parts_dir.glob("part-*.jsonl.gz"):
            stale.unlink()
        rows = 0
        index = []
        buffer = []
        size = 0

        def flush(number):
            payload = "".join(buffer).encode("utf8")
            target = parts_dir / f"part-{number:03d}.jsonl.gz"
            with gzip.GzipFile(filename="", mode="wb", fileobj=target.open("wb"), mtime=0) as stream:
                stream.write(payload)
            index.append(dict(part=target.name, rows=len(buffer), bytes=len(payload),
                              sha256=hashlib.sha256(payload).hexdigest()))
            buffer.clear()

        with source.open(encoding="utf8", newline="") as handle:
            for line in handle:
                buffer.append(line)
                size += len(line.encode("utf8"))
                rows += 1
                if size >= PART_BYTES:
                    flush(len(index) + 1)
                    size = 0
        if buffer:
            flush(len(index) + 1)
        # 逐片回读，确认还原后与原始逐字节一致
        restored = b"".join(gzip.decompress((parts_dir / item["part"]).read_bytes()) for item in index)
        original = source.read_bytes()
        if restored != original:
            raise SystemExit(f"{name} 分片回读与原文件不一致")
        manifest[name] = dict(rows=rows, bytes=len(original), sha256=sha256(source), parts=index)
        print(f"{name}: {rows} 行 / {len(original)/1e6:.1f} MB -> {len(index)} 片")
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf8")
    print("写入", manifest_path)


def unpack(version):
    manifest = json.loads((version / "parts.json").read_text(encoding="utf8"))
    for name, info in manifest.items():
        source = version / name
        parts_dir = source.with_suffix(source.suffix + ".parts")
        chunks = []
        for item in info["parts"]:
            raw = gzip.decompress((parts_dir / item["part"]).read_bytes())
            if hashlib.sha256(raw).hexdigest() != item["sha256"]:
                raise SystemExit(f"{item['part']} 哈希不符")
            chunks.append(raw)
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_bytes(b"".join(chunks))
        if sha256(source) != info["sha256"]:
            raise SystemExit(f"{name} 还原后哈希不符")
        print(f"{name}: 已还原 {info['rows']} 行，哈希一致")


if __name__ == "__main__":
    argv = sys.argv[1:]
    modes = [item for item in argv if item in ("--pack", "--unpack")]
    rest = [item for item in argv if item not in modes and not item.startswith("--")]
    if len(modes) != 1 or len(rest) != 1:
        raise SystemExit("用法：python 打包.py --pack|--unpack <版本目录>")
    target = Path(rest[0]).resolve()
    pack(target) if modes[0] == "--pack" else unpack(target)

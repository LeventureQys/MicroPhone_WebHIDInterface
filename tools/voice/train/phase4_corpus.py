"""Split or restore the byte-for-byte frozen phase-four training and review JSONL."""
import argparse
import gzip
import shutil
from itertools import islice
from pathlib import Path
from tempfile import TemporaryDirectory

from train_phase4 import DATA, read_json, sha256

ROWS_PER_PART = 10_000
FILES = ("sft/train.jsonl", "review/train.jsonl")


def part_paths(path, rows):
    count = (rows + ROWS_PER_PART - 1) // ROWS_PER_PART
    directory = path.with_suffix(".parts")
    return [directory / f"part-{index:03d}.jsonl.gz" for index in range(1, count + 1)]


def split(path, expected, rows):
    if sha256(path) != expected:
        raise ValueError(f"SHA-256 mismatch: {path}")
    parts = part_paths(path, rows)
    parts[0].parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=parts[0].parent) as directory, path.open("rb") as source:
        for part in parts:
            with (Path(directory) / part.name).open("wb") as stream:
                with gzip.GzipFile(filename="", fileobj=stream, mode="wb", mtime=0, compresslevel=6) as archive:
                    archive.writelines(islice(source, ROWS_PER_PART))
        if source.read(1):
            raise ValueError(f"Unexpected extra rows: {path}")
        for part in parts:
            (Path(directory) / part.name).replace(part)
    print(f"{path}: wrote {len(parts)} parts")


def restore(path, expected, rows):
    if path.is_file():
        if sha256(path) != expected:
            raise ValueError(f"SHA-256 mismatch: {path}")
        return
    parts = part_paths(path, rows)
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        with temporary.open("wb") as output:
            for part in parts:
                with gzip.open(part, "rb") as source:
                    shutil.copyfileobj(source, output)
        if sha256(temporary) != expected:
            raise ValueError(f"Joined SHA-256 mismatch: {path}")
        temporary.replace(path)
    print(f"{path}: restored from {len(parts)} parts")


def process_corpus(operation, data=DATA, manifest=None):
    if manifest is None:
        manifest = read_json(data / "manifest.json")
    rows = manifest["counts"]["train"]["rows"]
    for name in FILES:
        operation(data / name, manifest["files"][name], rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("split", "restore"))
    args = parser.parse_args()
    try:
        process_corpus(split if args.action == "split" else restore)
    except (OSError, EOFError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

"""Install the exact inputs for local phase-four LoRA training."""
import argparse
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from phase4_corpus import process_corpus, restore
from train_phase4 import DATA, M4, VOICE, read_json, sha256

MODEL = "Qwen/Qwen3-1.7B"
REVISION = "70d244cc86ccca08cf5af4e1e306ecf908b1ad5e"
BASE = VOICE / "models/base-hf/Qwen3-1.7B"
PARENT = VOICE / "train/phase4-parent"
ADAPTER = "adapter/adapter_model.safetensors"
ADAPTER_SHA = "76afbe617226009ddb8dd085cb34bc57b75ee626899a21c4949e9e5bb33ca1c4"
ADAPTER_URL = (
    "https://media.githubusercontent.com/media/LeventureQys/MicroPhone_WebHIDInterface/"
    "72c89c4da7bce80bbe4d0de760ac5dd13e060ed8/tools/voice/train/phase4-parent/"
    + ADAPTER
)
MODEL_FILES = {
    "config.json": "1ddb5b89ebc90dcb417a45c213d818577e65976454d29385c8f6140771d95197",
    "generation_config.json": "2325da0f15bb848e018c5ae071b7943332e9f871d6b60e2ed22ca97d4cb993d2",
    "LICENSE": "832dd9e00a68dd83b3c3fb9f5588dad7dcf337a0db50f7d9483f310cd292e92e",
    "merges.txt": "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5",
    "model-00001-of-00002.safetensors": "169ad53ec313c3a34b06c0809216e4fc072cce444a5d4ff2b59690d064130ed5",
    "model-00002-of-00002.safetensors": "912becff8d60672aa8628ef08c05898d9adf17c2ad4ae3caf99b065622fdeff9",
    "model.safetensors.index.json": "0d660e94b165eb912669a5249dff44b83188c4777a07ddb9611fb78d91b0578d",
    "tokenizer_config.json": "d5d09f07b48c3086c508b30d1c9114bd1189145b74e982a265350c923acd8101",
    "tokenizer.json": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4",
    "vocab.json": "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910",
}
PARENT_FILES = {
    "config.json": "5a4f4dc6f092b8cc57ca39bfe28de099ff7b8b1f662227752edf6eff9c136caa",
    "train_suffix.py": "86fad407f7b49fd922c0c36358d1d7f5463f98cde3b6cbebe4335b5d3683b57a",
    "common.py": "5ec12f6fa8e52deade5ac0024c1133f60bd48716e0217d1fb62079beafb8e146",
    "adapter/adapter_config.json": "4a64e35fba3da3b038d08f7336a065089ad8d6a4990cf8b39a29e225003e9571",
}


def verify_files(root, files):
    for name, expected in files.items():
        path = root / name
        if not path.is_file() or sha256(path) != expected:
            raise ValueError(f"Missing file or SHA-256 mismatch: {path}")


def install_file(source, destination, expected, open_source):
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as directory:
        temporary = Path(directory) / destination.name
        with open_source(source) as data, temporary.open("wb") as output:
            shutil.copyfileobj(data, output)
        if sha256(temporary) != expected:
            raise ValueError(f"SHA-256 mismatch: {source}")
        temporary.replace(destination)


def install_adapter(offline):
    destination = M4 / ADAPTER
    if destination.exists():
        verify_files(M4, {ADAPTER: ADAPTER_SHA})
        return
    source = PARENT / ADAPTER
    if source.is_file():
        install_file(source, destination, ADAPTER_SHA, lambda path: path.open("rb"))
        return
    if offline:
        raise FileNotFoundError(f"Missing offline M4 adapter: {destination}")
    print("Downloading the frozen M4 adapter from GitHub.")
    install_file(ADAPTER_URL, destination, ADAPTER_SHA, lambda url: urlopen(url, timeout=60))


def prepare(offline):
    manifest = read_json(DATA / "manifest.json")
    process_corpus(restore, DATA, manifest)
    verify_files(DATA, manifest["files"])
    verify_files(PARENT, PARENT_FILES)
    verify_files(VOICE / "prompts", {
        "system.zh.txt": read_json(DATA / "长度复核.json")["prodPromptSHA256"],
    })
    if not read_json(DATA / "复验结果.json")["machinePass"]:
        raise ValueError("Missing corpus execution verification")
    print("Verified corpus and production prompt.")

    missing = [name for name in MODEL_FILES if not (BASE / name).is_file()]
    if missing and not offline:
        from huggingface_hub import snapshot_download

        snapshot_download(MODEL, revision=REVISION, allow_patterns=missing, local_dir=BASE)
    verify_files(BASE, MODEL_FILES)
    print(f"Verified {MODEL} at {REVISION}.")

    for name, expected in PARENT_FILES.items():
        destination = M4 / name
        if destination.exists():
            verify_files(M4, {name: expected})
            continue
        install_file(PARENT / name, destination, expected, lambda path: path.open("rb"))
    install_adapter(offline)
    print(f"Phase-four input files are ready in {DATA}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true", help="Use a previously downloaded base model and M4 adapter.")
    args = parser.parse_args()
    try:
        prepare(args.offline)
    except (OSError, EOFError, ValueError) as error:
        parser.exit(1, f"{error}\nCheck the corpus parts and pinned model files before retrying.\n")


if __name__ == "__main__":
    main()

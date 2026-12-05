"""SubStage 5.3：调用 pipeline 的提示词选项并记录实际提示词摘要。

    python tools/voice/eval/prompt_shim.py --eval-prompt system --text "高音少" --sink dry --no-tts

- `--eval-prompt fewshot`：system 正文加示例；
- `--eval-prompt system`：system 消息 = `prompts/system.zh.txt` 全文，不拼 few-shot。

退出码与 `pipeline.py` 完全一致（本文件不新增任何退出码）。
stdout 仍只有一行 JSON（`pipeline.py` 的约定），自述走 stderr：

    [eval-shim] promptMode=system fewshots=0 systemSha256=<前16位> systemChars=<n>
"""

from __future__ import annotations

import os
import sys

_VOICE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _VOICE_DIR not in sys.path:
    sys.path.insert(0, _VOICE_DIR)

import llm as llm_module  # noqa: E402  - SubStage 3.3
import pipeline  # noqa: E402  - SubStage 4.3

PROMPT_MODES = ('system', 'fewshot')
DEFAULT_PROMPT_MODE = 'fewshot'


def _configure_stdio() -> None:
    for handle in (sys.stdout, sys.stderr):
        if hasattr(handle, 'reconfigure'):
            try:
                handle.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
            except (ValueError, OSError):
                pass


def take_option(argv: list[str], name: str, default: str | None = None) -> tuple[list[str], str | None]:
    """把 `--name value` / `--name=value` 从 argv 里摘出来（其余原样留给 pipeline.py）。"""

    rest: list[str] = []
    value = default
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == name:
            if index + 1 >= len(argv):
                raise SystemExit(f'{name} 需要值')
            value = argv[index + 1]
            index += 2
            continue
        if arg.startswith(name + '='):
            value = arg[len(name) + 1:]
            index += 1
            continue
        rest.append(arg)
        index += 1
    return rest, value


def make_client_class(prompt_mode: str):
    """生成一个只换 system 消息的 `PlanClient` 子类（其余行为继承，避免复制逻辑）。"""

    class EvalPlanClient(llm_module.PlanClient):  # type: ignore[misc, valid-type]
        def __init__(self, *args, **kwargs):  # noqa: ANN002, ANN003 - 透传给父类
            kwargs['prompt_mode'] = prompt_mode
            super().__init__(*args, **kwargs)
            self.prompt_mode = prompt_mode

    return EvalPlanClient


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    raw = list(sys.argv[1:] if argv is None else argv)
    rest, prompt_mode = take_option(raw, '--eval-prompt', DEFAULT_PROMPT_MODE)
    if prompt_mode not in PROMPT_MODES:
        print(f'--eval-prompt 只能是 {"|".join(PROMPT_MODES)}，收到 {prompt_mode}', file=sys.stderr)
        return pipeline.EXIT_ARGS

    probe = make_client_class(prompt_mode)  # 只为打印自述，不发起请求
    try:
        described = probe(base_url='http://127.0.0.1:9')  # 端口不监听无所谓：构造不发请求
        print(
            f'[eval-shim] promptMode={prompt_mode} fewshots={len(described.fewshots)} '
            f'systemSha256={described.system_sha256[:16]} systemChars={len(described.system_message)}',
            file=sys.stderr,
        )
    except Exception as exc:  # noqa: BLE001 - 自述失败不该拦住评测
        print(f'[eval-shim] 提示词自述失败（不影响评测）：{exc}', file=sys.stderr)

    return pipeline.main([*rest, '--prompt-mode', prompt_mode])


if __name__ == '__main__':
    sys.exit(main())

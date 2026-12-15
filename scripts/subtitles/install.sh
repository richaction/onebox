#!/bin/sh
# Optional install. Nothing in this directory is a Tauri resource or sidecar.
set -eu
test "$(uname -sm)" = "Darwin arm64" || { echo '本地 MLX 识别当前仅支持 Apple Silicon。' >&2; exit 1; }
command -v uv >/dev/null || { echo '请先安装 uv。' >&2; exit 1; }
dir="$HOME/Library/Application Support/com.onebox.editor/subtitles"
mkdir -p "$dir"
if [ ! -x "$dir/env/bin/python" ]; then uv venv --python 3.12 "$dir/env"; fi
engine=${1:-qwen}
case "$engine" in
    qwen) packages="mlx-audio==0.6.11" ;;
    whisper) packages="mlx-whisper==0.4.3" ;;
    both) packages="mlx-audio==0.6.11 mlx-whisper==0.4.3" ;;
    *) echo "usage: $0 [qwen|whisper|both]" >&2; exit 1 ;;
esac
uv pip install --python "$dir/env/bin/python" $packages soundfile socksio
install -m 644 "$(dirname "$0")/recognize.py" "$dir/recognize.py"
cd "$dir"
HF_HUB_DISABLE_XET=1 env/bin/python -I - "$engine" <<'PY'
from huggingface_hub import snapshot_download
import sys
models = [
    ("qwen", "Qwen3-ASR-1.7B-8bit", "a8379a2e2f9e313c9292cdf1af4055ab56d50d55"),
    ("qwen", "Qwen3-ForcedAligner-0.6B-8bit", "0e1a68e91d815300c7c9754b2a7639378b23db15"),
    ("whisper", "whisper-large-v3-mlx-8bit", "04ca5b03c22d72ddf4f4b2d808a28bf9902fb71a"),
]
for engine, name, rev in models:
    if sys.argv[1] in (engine, "both"):
        snapshot_download("mlx-community/" + name, revision=rev, local_dir=name,
                          ignore_patterns=["*.md", "*.py", "*.png"])
PY

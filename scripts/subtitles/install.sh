#!/bin/sh
# Optional CLI installation. The desktop app can provision the same model independently.
set -eu
test "$(uname -sm)" = "Darwin arm64" || { echo '本地 MLX 识别当前仅支持 Apple Silicon。' >&2; exit 1; }
command -v uv >/dev/null || { echo '请先安装 uv。' >&2; exit 1; }
dir="$HOME/Library/Application Support/com.onebox.editor/subtitles"
mkdir -p "$dir"
if [ ! -x "$dir/env/bin/python" ]; then uv venv --python 3.12 "$dir/env"; fi
test "${1:-qwen}" = qwen || { echo 'usage: install.sh [qwen]' >&2; exit 1; }
uv pip install --python "$dir/env/bin/python" mlx-audio==0.6.11 soundfile socksio
install -m 644 "$(dirname "$0")/recognize.py" "$dir/recognize.py"
install -m 644 "$(dirname "$0")/models.py" "$dir/models.py"
models=$(cat "$(dirname "$0")/models.json")
cd "$dir"
env/bin/python -I models.py "$models"

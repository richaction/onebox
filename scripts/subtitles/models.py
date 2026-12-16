"""Pinned MLX snapshots for the optional subtitle plugins. Run from the new runtime."""
import hashlib
import json
import os
import sys
from pathlib import Path

os.environ.update(HF_HUB_DISABLE_XET="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
                  HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DOWNLOAD_TIMEOUT="60")
from huggingface_hub import snapshot_download

MODELS = json.loads(sys.argv[1])


def valid(file, digest):
    if not file.is_file() or file.is_symlink():
        return False
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == digest


for name, revision, digest in MODELS:
    weights = Path(name) / "model.safetensors"
    skip = ["*.md", "*.py", "*.png"]
    # An update can reuse identical weights. Never write into the previous snapshot.
    if len(sys.argv) > 2:
        old = Path(sys.argv[2]) / weights
        if valid(old, digest):
            weights.parent.mkdir(exist_ok=True)
            os.link(old, weights)
            skip.append(weights.name)
    snapshot_download("mlx-community/" + name, revision=revision, local_dir=name,
                      ignore_patterns=skip, token=False)
    if weights.name not in skip and not valid(weights, digest):
        raise ValueError("Invalid weights for " + name)

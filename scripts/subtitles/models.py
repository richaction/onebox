"""Pinned MLX snapshots for the optional subtitle plugins. Run from the new runtime."""
import hashlib
import os
import sys
from pathlib import Path

os.environ.update(HF_HUB_DISABLE_XET="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
                  HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DOWNLOAD_TIMEOUT="60")
from huggingface_hub import snapshot_download

MODELS = [
    ("Qwen3-ASR-1.7B-8bit", "a8379a2e2f9e313c9292cdf1af4055ab56d50d55",
     "bf304b009cc7eca79283056f787b44c952d24ac22cec787b39732bba3c23c13c"),
    ("Qwen3-ForcedAligner-0.6B-8bit", "0e1a68e91d815300c7c9754b2a7639378b23db15",
     "be19ef8ac4326d032e7673342930b14c2df30bd68c1632493b0f563e30829f91"),
]


def valid(file, digest):
    if not file.is_file() or file.is_symlink():
        return False
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == digest


for name, revision, digest in MODELS:
    weights = Path(name) / "model.safetensors"
    skip = ["*.md", "*.py", "*.png"]
    # An update can reuse identical weights. Never write into the previous snapshot.
    if len(sys.argv) > 1:
        old = Path(sys.argv[1]) / weights
        if valid(old, digest):
            weights.parent.mkdir(exist_ok=True)
            os.link(old, weights)
            skip.append(weights.name)
    snapshot_download("mlx-community/" + name, revision=revision, local_dir=name,
                      ignore_patterns=skip, token=False)
    if weights.name not in skip and not valid(weights, digest):
        raise ValueError("Invalid weights for " + name)

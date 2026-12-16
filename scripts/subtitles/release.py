"""Build a signed Qwen plugin feed. No network access or publishing."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
OPENSSL = "/usr/bin/openssl"


def version(value):
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}", value):
        raise argparse.ArgumentTypeError("Expected major.minor.patch")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", type=version)
    parser.add_argument("--mlx-audio", type=version, required=True)
    parser.add_argument("--notes", required=True)
    parser.add_argument("--runtime-mb", type=int, required=True,
                        help="Estimated download in decimal MB without model weights")
    parser.add_argument("--key", type=Path, default=Path.home() / ".config/onebox/qwen-release.pem")
    parser.add_argument("--output", type=Path, default=HERE / "qwen.json")
    args = parser.parse_args()
    if not 0 < args.runtime_mb <= 10000 or not 0 < len(args.notes.strip()) <= 500:
        parser.error("Expected 1–10000 MB and 1–500 characters of notes")
    if args.output.exists():
        old = json.loads(json.loads(args.output.read_text(encoding="utf-8"))["payload"])["version"]
        if tuple(map(int, args.version.split("."))) <= tuple(map(int, old.split("."))):
            parser.error("Increment the plugin version before publishing")
    worker = (HERE / "recognize.py").read_text(encoding="utf-8")
    compile(worker, "recognize.py", "exec")
    release = dict(schema=1, plugin="qwen", target="darwin-arm64", version=args.version,
                   mlx_audio=args.mlx_audio, runtime_mb=args.runtime_mb, notes=args.notes.strip(),
                   models=json.loads((HERE / "models.json").read_text(encoding="utf-8")), worker=worker)
    payload = json.dumps(release, ensure_ascii=False)
    signed = subprocess.check_output([OPENSSL, "dgst", "-sha256", "-sign", args.key],
                                     input=payload.encode())
    with tempfile.NamedTemporaryFile() as sig:
        sig.write(signed)
        sig.flush()
        subprocess.run([OPENSSL, "dgst", "-sha256", "-verify", HERE / "release-public.pem",
                        "-signature", sig.name], input=payload.encode(), check=True)
    feed = json.dumps(dict(payload=payload, signature=list(signed)), ensure_ascii=False) + "\n"
    if len(feed.encode()) > 65536:
        parser.error("Release exceeds the 64 KiB feed limit")
    args.output.write_text(feed, encoding="utf-8")


if __name__ == "__main__":
    main()

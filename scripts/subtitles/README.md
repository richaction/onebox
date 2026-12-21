# Qwen3-ASR plugin releases

Onebox checks the signed [qwen.json](qwen.json) on the public `main` branch. A copy ships with the app for offline fallback. The model names and MLX snapshot commits in [models.json](models.json) identify the actual weights. The internal three-part release number orders compatible updates to the worker, engine or snapshots. It is independent of the Onebox, MLX Audio and Qwen versions.

## Publishing a compatible release

1. Update [recognize.py](recognize.py) or the pinned model commits and SHA-256 weight hashes in [models.json](models.json). Schema 1 supports the two existing MLX architectures and weight sizes on Apple Silicon with Python 3.12. Changing those constraints requires a new client. For an engine update, also adjust the optional CLI pin in [install.sh](install.sh).
2. Run the signing utility on a trusted machine. Increment the internal release number for every change. Provide the tested MLX Audio version, estimated runtime download in decimal MB excluding model weights and brief user-facing notes.

   ```sh
   python3 scripts/subtitles/release.py 1.0.1 --mlx-audio 0.6.11 --runtime-mb 200 --notes '改进长音频切分。'
   ```

   The tool expects a P-256 signing key at `~/.config/onebox/qwen-release.pem` or via `--key`. Keep the private key and its backup outside the repository. The tool checks signatures against [release-public.pem](release-public.pem) before writing the feed.
3. Run `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib subtitle_plugins`. For an isolated upgrade test against the previous client, generate the candidate with `--output` outside the checkout, set `ONEBOX_TEST_RELEASE` to its path, `ONEBOX_TEST_QWEN` to a complete local installation and `ONEBOX_TEST_WAV` to a mono 16 kHz sample. Run the ignored `live_qwen_update` test with network access.
4. Review and publish the generated feed with its sources. Making the feed available on GitHub's `main` branch releases the update independently of the desktop build. Clients verify the signature, reject conflicting or older releases and recheck the confirmed version before installing into a separate slot.

## Whisper Small for Apple Silicon

Onebox installs the [DeepAILab arm64 CLI package](https://www.npmjs.com/package/@deepailab/whisper-cpp-darwin-arm64/v/1.9.6) and the [multilingual Small Q5_1 weights](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin) on demand. The installer extracts only the CLI, license and notice. It runs no npm scripts. Audio stays local. The CLI writes SRT into the job's temporary directory, then Onebox imports the cues into the usual subtitle sidecar.

Whisper uses a separate pair of install slots. Update the pinned URLs, sizes, hashes and plugin version in `src-tauri/src/subtitle_plugins/whisper.rs` together. The app verifies the package and model on install and the executable before each launch. To test installation, transcription and removal in a temporary directory, set `ONEBOX_TEST_VIDEO` to an absolute path to a short MP4 with speech and run the following on an Apple Silicon Mac with the FFmpeg sidecar built.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib live_install_whisper -- --ignored
```

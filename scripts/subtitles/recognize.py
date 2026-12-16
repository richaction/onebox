"""Optional Apple Silicon subtitle worker. All inputs are local, including model paths."""
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf

os.environ["HF_HUB_OFFLINE"] = "1"
ROOT = Path(__file__).resolve().parent
QWEN = ROOT / "Qwen3-ASR-1.7B-8bit"
ALIGNER = ROOT / "Qwen3-ForcedAligner-0.6B-8bit"


def recognize(source):
    from mlx_audio.stt import load
    model = load(str(QWEN))
    aligner = load(str(ALIGNER))
    words, transcript = [], []
    with sf.SoundFile(source) as stream:
        assert stream.samplerate == 16000
        while stream.tell() < len(stream):
            offset = stream.tell()
            audio = stream.read(16000 * 150, dtype="float32")
            # Split long recordings at the quietest 200 ms in the last ten seconds.
            if stream.tell() < len(stream):
                rms = np.mean(audio[-160000:].reshape(-1, 3200) ** 2, axis=1)
                cut = len(audio) - 160000 + int(rms.argmin()) * 3200 + 1600
                stream.seek(offset + cut)
                audio = audio[:cut]
            text = model.generate(audio).text.strip()
            if not text:
                continue
            transcript.append(text)
            language = "Chinese" if any("\u4e00" <= c <= "\u9fff" for c in text) else "English"
            result = aligner.generate(audio, text=text, language=language)
            # Restore original punctuation and spacing stripped by forced alignment.
            pos = 0
            for item in result.items:
                start = pos
                for _ in range(sum(c.isalnum() for c in item.text)):
                    while pos < len(text) and not text[pos].isalnum():
                        pos += 1
                    pos += 1
                while pos < len(text) and not text[pos].isalnum() and not text[pos].isspace():
                    pos += 1
                words.append(dict(text=text[start:pos], start=offset / 16000 + item.start_time,
                                  end=offset / 16000 + item.end_time))
    return " ".join(transcript), words


if __name__ == "__main__":
    _, source, output = sys.argv[1:]
    started = time.monotonic()
    text, words = recognize(source)
    Path(output).write_text(json.dumps(dict(text=text, words=words,
        seconds=time.monotonic() - started), ensure_ascii=False), encoding="utf8")

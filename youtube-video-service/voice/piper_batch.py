"""Stand-in voice (Piper, free, CPU). Reads JSONL {id, text, slow} on stdin-file, writes <out>/<id>.wav,
prints one JSON line per unit: {"id", "seconds"}. Loads the model once for all units.
Usage: python3 piper_batch.py <model.onnx> <units.jsonl> <outdir>
Only for timing and testing: the real voice is the client's ElevenLabs clone."""
import json, sys, wave, os

model, src, out = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(out, exist_ok=True)
from piper import PiperVoice  # noqa: E402

voice = PiperVoice.load(model)
try:
    from piper import SynthesisConfig  # piper-tts >= 1.3
except ImportError:  # older API
    SynthesisConfig = None

with open(src, encoding="utf-8") as f:
    for line in f:
        if not line.strip():
            continue
        u = json.loads(line)
        path = os.path.join(out, u["id"] + ".wav")
        scale = 1.1 if u.get("slow") else 1.0
        with wave.open(path, "wb") as w:
            if SynthesisConfig is not None:
                voice.synthesize_wav(u["text"], w, syn_config=SynthesisConfig(length_scale=scale))
            else:
                voice.synthesize(u["text"], w, length_scale=scale)
        with wave.open(path, "rb") as r:
            secs = r.getnframes() / float(r.getframerate())
        print(json.dumps({"id": u["id"], "seconds": round(secs, 3)}), flush=True)

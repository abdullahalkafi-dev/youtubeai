"""An original, licence-free music bed: a slow dark minor pad with a soft low pulse. usage: make_bed.py out.wav [seconds]"""
import sys, wave
import numpy as np
SR = 44100
rng = np.random.default_rng(26)
note = lambda n: 440.0 * 2 ** ((n - 69) / 12)
CHORDS = [[45, 57, 60, 64, 71], [41, 53, 57, 60, 64], [38, 50, 57, 60, 65], [40, 52, 55, 59, 62]]  # Am9 Fmaj7 Dm7 Em7
BAR = 9.0

def smooth(x, hz):
    f = np.fft.rfft(x); fr = np.fft.rfftfreq(len(x), 1 / SR)
    return np.fft.irfft(f / (1 + (fr / hz) ** 4), len(x))

def pad(ch, dur):
    n = int(dur * SR); t = np.arange(n) / SR; out = np.zeros((2, n))
    for i, m in enumerate(ch):
        for side in (0, 1):
            for det in (-0.06, 0.05):
                f = note(m + det * (1 if side else -1)); ph = rng.uniform(0, 6.28)
                wob = 0.0015 * np.sin(2 * np.pi * (0.13 + 0.03 * i) * t + ph)
                for h, a in ((1, 1.0), (2, 0.35), (3, 0.16), (4, 0.07)):
                    out[side] += a * np.sin(2 * np.pi * f * h * (t + wob / 6) + ph * h) * (1.5 if i == 0 else 0.55)
    env = np.minimum(1, t / 3.2) * np.minimum(1, (dur - t) / 3.2)
    return out * env

def main(path, seconds=144.0):
    n = int(seconds * SR); over = int(3.2 * SR); mix = np.zeros((2, n + over * 2)); t0 = 0.0; k = 0
    while t0 < seconds - 0.1:
        p = pad(CHORDS[k % 4], BAR + 3.2); a = int(t0 * SR); e = min(a + p.shape[1], mix.shape[1]); mix[:, a:e] += p[:, : e - a]; t0 += BAR; k += 1
    # soft low pulse, twice a bar
    for j in range(int(seconds / (BAR / 2))):
        a = int(j * BAR / 2 * SR); d = np.arange(int(0.9 * SR)) / SR
        hit = 2.2 * np.sin(2 * np.pi * (46 * d + 6 * (1 - np.exp(-d * 18)))) * np.exp(-d * 5.5); mix[:, a:a + len(hit)] += hit
    mix[:, :over * 2] += mix[:, n:n + over * 2]; mix = mix[:, :n]  # the tail goes over the start, so it loops without a seam
    mix = np.stack([smooth(c, 900) for c in mix])
    air = np.stack([smooth(rng.normal(0, 1, n), 500) for _ in range(2)]); mix += air * 0.05 * np.abs(mix).max() / np.abs(air).max()
    ir = np.stack([rng.normal(0, 1, int(2.4 * SR)) * np.exp(-np.arange(int(2.4 * SR)) / SR * 2.2) for _ in range(2)])
    wet = np.stack([np.fft.irfft(np.fft.rfft(mix[c]) * np.fft.rfft(ir[c], n), n) for c in range(2)])
    mix = mix / np.abs(mix).max() + 0.45 * smooth(wet[0], 1500) / np.abs(wet).max() * np.array([[1], [0]]) + 0.45 * smooth(wet[1], 1500) / np.abs(wet).max() * np.array([[0], [1]])
    pcm = (mix / np.abs(mix).max() * 0.6 * 32767).astype('<i2').T.tobytes()
    with wave.open(path, 'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm)

main(sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 144.0)

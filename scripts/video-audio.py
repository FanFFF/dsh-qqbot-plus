#!/usr/bin/env python3
"""Synthesize a low ambient bed for a code-animation video.

Usage: video-audio.py <duration> <cuts-json> <out.wav>
"""
import json
import sys
import wave

import numpy as np

SR = 48000
DUR = float(sys.argv[1])
CUTS = json.loads(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else []
OUT = sys.argv[3] if len(sys.argv) > 3 else 'audio-bed.wav'
if not CUTS:
    CUTS = [DUR * x for x in (0.16, 0.34, 0.52, 0.70, 0.88)]

n = int(SR * DUR)
t = np.arange(n) / SR
rng = np.random.default_rng(20261110)

drone = (0.22 * np.sin(2 * np.pi * 55.0 * t)
         + 0.11 * np.sin(2 * np.pi * 110.0 * t + 0.4)
         + 0.055 * np.sin(2 * np.pi * 164.81 * t + 1.1)
         + 0.022 * np.sin(2 * np.pi * 220.0 * t + 2.0))
drone *= 0.72 + 0.28 * np.sin(2 * np.pi * 0.05 * t - np.pi / 2)

phase = np.mod(t, 0.5)
pulse = 0.26 * np.sin(2 * np.pi * 58.0 * t) * np.exp(-15.0 * phase)
sub = 0.14 * np.sin(2 * np.pi * 41.0 * t) * np.exp(-6.0 * np.mod(t, 2.0))

impacts = np.zeros(n)
for ti in CUTS:
    d = t - float(ti)
    m = d >= 0
    dd = np.where(m, d, 0)
    env = np.exp(-3.2 * dd) * m
    swp = 74.0 - 26.0 * np.minimum(dd, 1.0)
    impacts += 0.42 * env * np.sin(2 * np.pi * swp * dd)

noise = rng.normal(0, 1, n)
lp = np.zeros(n)
a = 0.02
for i in range(1, n):
    lp[i] = lp[i - 1] + a * (noise[i] - lp[i - 1])
air = 0.09 * lp * (0.5 + 0.5 * np.sin(2 * np.pi * 0.037 * t + 2.2))
shimmer = 0.012 * np.sin(2 * np.pi * 440.0 * t) * (0.5 + 0.5 * np.sin(2 * np.pi * 0.11 * t + 0.7))
mix = drone + pulse + sub + impacts + air + shimmer

delay = int(0.011 * SR)
L = mix
R = np.concatenate([np.zeros(delay), mix[:-delay]]) * 0.97
mid = (L + R) / 2
L = mid + (L - mid) * 1.15
R = mid + (R - mid) * 1.15

fade_in = np.clip(t / 0.9, 0, 1)
fade_out = np.clip((DUR - t) / 1.4, 0, 1)
env = (fade_in * fade_out) ** 1.2
L *= env
R *= env

peak = max(np.max(np.abs(L)), np.max(np.abs(R))) or 1.0
g = (10 ** (-1.5 / 20)) / peak
L *= g
R *= g
rms = np.sqrt(np.mean(((L + R) / 2) ** 2))
print('peak', round(20 * np.log10(peak * g), 2), 'dBFS rms', round(20 * np.log10(rms), 2), 'dBFS')

data = np.empty((n, 2), dtype=np.int16)
data[:, 0] = np.clip(L * 32767, -32768, 32767).astype(np.int16)
data[:, 1] = np.clip(R * 32767, -32768, 32767).astype(np.int16)
with wave.open(OUT, 'wb') as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(data.tobytes())
print('wrote', OUT)

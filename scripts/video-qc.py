#!/usr/bin/env python3
"""Cheap visual QC for rendered frame sequences: black/freeze runs and frame means."""
import glob
import json
import os
import sys

import numpy as np
from PIL import Image

frames_dir = sys.argv[1]
fps = float(sys.argv[2]) if len(sys.argv) > 2 else 30.0
files = sorted(glob.glob(os.path.join(frames_dir, '*.jpg')))
if not files:
    print(json.dumps({'ok': False, 'error': 'no frames'}))
    sys.exit(0)

means = []
diffs = []
prev = None
for f in files:
    im = Image.open(f).convert('L').resize((240, 135))
    a = np.asarray(im, dtype=np.float32)
    means.append(float(a.mean()))
    if prev is not None:
        diffs.append(float(np.abs(a - prev).mean()))
    prev = a

def runs(values, predicate, min_len):
    out = []
    start = None
    for i, v in enumerate(values):
        if predicate(v):
            if start is None:
                start = i
        elif start is not None:
            if i - start >= min_len:
                out.append([start, i - 1])
            start = None
    if start is not None and len(values) - start >= min_len:
        out.append([start, len(values) - 1])
    return out

black = runs(means, lambda v: v < 2.0, max(2, int(0.7 * fps)))
freeze = runs(diffs, lambda v: v < 0.06, max(2, int(0.8 * fps)))
print(json.dumps({
    'ok': True,
    'frames': len(files),
    'meanMin': round(min(means), 2),
    'meanMax': round(max(means), 2),
    'blackRuns': black,
    'freezeRuns': freeze,
    'blackSec': round(sum(b - a + 1 for a, b in black) / fps, 2),
    'freezeSec': round(sum(b - a + 1 for a, b in freeze) / fps, 2),
}, ensure_ascii=False))

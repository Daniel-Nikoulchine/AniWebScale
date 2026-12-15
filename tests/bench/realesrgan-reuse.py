import hashlib
import json
import subprocess
import sys
from pathlib import Path

import numpy as np


def affected_counts(changed):
    counts = []
    for _ in range(18):
        horizontal = changed.copy()
        horizontal[:, 1:] |= changed[:, :-1]
        horizontal[:, :-1] |= changed[:, 1:]
        changed = horizontal.copy()
        changed[1:, :] |= horizontal[:-1, :]
        changed[:-1, :] |= horizontal[1:, :]
        counts.append(np.count_nonzero(changed))
    return counts


def analyze(source, timing):
    width, height = timing["width"], timing["height"]
    frames = timing["warmup"] + timing["iterations"]
    digest = hashlib.sha256()
    counts = np.zeros(18, dtype=np.int64)
    if not timing["warmup"] or timing["hashAll"]:
        raise ValueError("Expected a timed clip with warmup frames")
    command = [
        "ffmpeg", "-nostdin", "-loglevel", "error", "-xerror", "-i", source,
        "-map", "0:v:0", "-vf", f"scale={width}:{height}", "-fps_mode", "passthrough",
        "-threads", "1", "-frames:v", str(frames), "-pix_fmt", "rgba", "-f", "rawvideo", "-"
    ]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as decoder:
        for index in range(frames):
            raw = decoder.stdout.read(width * height * 4)
            digest.update(raw)
            pixels = np.frombuffer(raw, dtype=np.uint32).reshape(height, width)
            if index >= timing["warmup"]:
                counts += affected_counts(pixels != previous)
            previous = pixels
    if decoder.returncode or digest.hexdigest() != timing["rgbaSha256"]:
        raise ValueError("Decoded frames differ from the timed clip")
    sites = width * height * timing["iterations"]
    operations = 18 * np.array([3 * 64] + [64 * 64] * 16 + [64 * 48])
    full = int(operations.sum()) * sites
    affected = int(counts @ operations)
    return {
        "rgbaSha256": digest.hexdigest(),
        "sitesPerLayer": sites,
        "affectedSitesByLayer": counts.tolist(),
        "fullFlops": full,
        "affectedFlops": affected,
        "skippableFraction": 1 - affected / full,
        "requiredTflopsFor100x": affected / (timing["clip"]["before"] / 100000) / 1e12
    }


if __name__ == "__main__":
    print(json.dumps(analyze(sys.argv[1], json.loads(Path(sys.argv[2]).read_text())), indent=2))

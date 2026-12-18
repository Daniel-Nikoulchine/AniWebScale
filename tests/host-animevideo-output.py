import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import urllib.request

import numpy as np


helpers = runpy.run_path(str(Path(__file__).with_name("host-target-downscale.py")))
binary = Path("native/linux-host/build/aniwebscale-ncnn-host")
baseline = Path(os.environ["REALESRGAN_BASELINE_HOST"])


class Host:
    def __init__(self, path):
        self.process = subprocess.Popen([str(path)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        helpers["framed"](self.process, {"type": "hello", "protocolVersion": 4, "requestId": "verify"})
        endpoint = helpers["read_framed"](self.process.stdout)
        self.url = f"http://127.0.0.1:{endpoint['httpPort']}/upscale"
        self.token = endpoint["httpToken"]
        self.frame_id = None
        self.output = None

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=10)

    def run(self, image, target, use_patch, stale=False):
        h, w, _ = image.shape
        tw, th = target
        headers = {"X-AniWebScale-Token": self.token, "Content-Type": "text/plain"}
        base = "0" if stale else self.frame_id
        if use_patch and base:
            headers["X-Frame-Base"] = base
        query = f"w={w}&h={h}&tw={tw}&th={th}"
        request = urllib.request.Request(f"{self.url}?{query}", data=image.tobytes(), headers=headers)
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = response.read()
            region = response.headers.get("X-Frame-Patch")
            self.frame_id = response.headers.get("X-Frame-Id")
            width = int(response.headers["X-Frame-Width"])
            height = int(response.headers["X-Frame-Height"])
        assert (width, height) == (tw or w * 4, th or h * 4)
        pixels = np.frombuffer(payload, np.uint8)
        if region:
            reference, x, y, pw, ph = map(int, region.split(","))
            assert use_patch and not stale and str(reference) == base
            assert 0 <= x < x + pw <= width and 0 <= y < y + ph <= height
            self.output[y:y + ph, x:x + pw] = pixels.reshape(ph, pw, 4)
        else:
            self.output = pixels.reshape(height, width, 4).copy()
        return self.output.tobytes(), bool(region), len(payload)


def frames(width, height):
    image = np.frombuffer(helpers["make_frame"](width, height), np.uint8).reshape(height, width, 4).copy()
    yield image, "initial"
    image[height // 2:height // 2 + 16, width // 2:width // 2 + 32, 1] ^= 217
    yield image, "center"
    image[0, 0, 2] ^= 227
    yield image, "corner"
    image[-7:, -7:, 1] ^= 246
    yield image, "stale"
    image[4:8, -4:, 0] ^= 1
    yield image, "no-base"
    rng = np.random.default_rng(32)
    image = rng.integers(0, 256, image.shape, dtype=np.uint8)
    yield image, "random"
    for _ in range(4):
        y, x = rng.integers(0, (height, width))
        image[y, x, 1] ^= 127
        yield image, "single"


def main():
    reference = Host(baseline)
    try:
        candidate = Host(binary)
        try:
            report = []
            for w, h, tw, th in [(23, 31, 0, 0), (24, 24, 0, 0), (129, 65, 0, 0),
                                  (199, 95, 0, 0), (853, 480, 1920, 1080), (640, 360, 2560, 1440),
                                  (853, 480, 853, 480), (401, 339, 814, 701), (401, 339, 900, 720),
                                  (103, 99, 0, 0), (107, 99, 0, 0)]:
                for image, case in frames(w, h):
                    expected, _, total = reference.run(image, (tw, th), False)
                    actual, partial, size = candidate.run(image, (tw, th), case != "no-base", case == "stale")
                    assert expected == actual, (w, h, tw, th, case)
                    if case in ("initial", "no-base", "random", "stale"):
                        assert not partial
                    if w == 853 and case in ("center", "corner", "single"):
                        assert partial
                    report.append({"input": [w, h], "target": [tw, th], "case": case, "patch": partial,
                                   "beforeBytes": total, "afterBytes": size,
                                   "beforeSha256": hashlib.sha256(expected).hexdigest(),
                                   "afterSha256": hashlib.sha256(actual).hexdigest()})
            path = Path("artifacts/realesrgan-host-parity.json")
            path.parent.mkdir(exist_ok=True)
            path.write_text(json.dumps(report, indent=2) + "\n")
            print(f"{len(report)} byte-identical frames, {sum(r['patch'] for r in report)} patches")
        finally:
            candidate.close()
    finally:
        reference.close()


if __name__ == "__main__":
    main()

import hashlib
import json
import struct
import sys
from pathlib import Path

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


def unpack(data):
    magic, count, params = struct.unpack_from("<4sII", data)
    if magic != b"WGSR" or len(data) != 12 + 2 * count + 4 * params:
        raise ValueError("Unexpected weight format")
    weights = np.frombuffer(data, "<f2", count, 12)
    values = np.frombuffer(data, "<f4", params, 12 + 2 * count)
    for cin, cout in [(3, 64)] + [(64, 64)] * 16 + [(64, 48)]:
        size = cout * max(cin, 4) * 9
        packed = weights[:size].reshape(cout // 4, -1, 3, 3, 4, 4)
        kernel = packed.transpose(0, 5, 1, 4, 2, 3).reshape(cout, -1, 3, 3)
        bias = values[:cout]
        slope = values[cout:2 * cout] if cout == 64 else None
        yield kernel[:, :cin], bias, slope
        weights = weights[size:]
        values = values[2 * cout:]
    assert not weights.size and not values.size


def direct(x, w):
    patches = sliding_window_view(x, (3, 3), axis=(1, 2))
    rows = patches.transpose(1, 2, 0, 3, 4).reshape(-1, w.shape[1] * 9)
    return (rows @ w.reshape(len(w), -1).T).T.reshape(len(w), *patches.shape[1:3])


def winograd(x, w, store):
    g = np.array([[1, 0, 0], [.5, .5, .5], [.5, -.5, .5], [0, 0, 1]], dtype=x.dtype)
    bt = np.array([[1, 0, -1, 0], [0, 1, 1, 0], [0, -1, 1, 0], [0, 1, 0, -1]], dtype=x.dtype)
    at = np.array([[1, 1, 1, 0], [0, 1, -1, -1]], dtype=x.dtype)
    tiles = sliding_window_view(x, (4, 4), axis=(1, 2))[:, ::2, ::2]
    u = store(g @ w @ g.T).transpose(2, 3, 0, 1)
    v = store(bt @ tiles @ bt.T).transpose(3, 4, 0, 1, 2)
    m = (u @ v.reshape(4, 4, len(x), -1)).transpose(2, 3, 0, 1)
    y = (at @ m @ at.T).reshape(len(w), *tiles.shape[1:3], 2, 2)
    return y.transpose(0, 1, 3, 2, 4).reshape(len(w), x.shape[1] - 2, x.shape[2] - 2)


def evaluate(rgb, layers, half, transformed, narrow=True):
    def store(x):
        return x.astype(np.float16).astype(np.float32) if half else x.astype(np.float64)

    low = x = store(rgb / 255)
    for kernel, bias, slope in layers:
        padded = np.pad(x, ((0, 0), (1, 1), (1, 1)))
        w = store(kernel)
        y = winograd(padded, w, store if narrow else np.asarray) if transformed else direct(padded, w)
        y += store(bias)[:, None, None]
        if slope is not None:
            y = np.where(y >= 0, y, y * store(slope)[:, None, None])
        x = store(y)
    return x.reshape(3, 16, *rgb.shape[1:]) + low[:, None]


def analyze(data, samples):
    layers = list(unpack(data))
    matrices = [w.reshape(len(w), -1).astype(np.float64) for w, _, _ in layers]
    rng = np.random.default_rng(421)
    fixtures = [rng.integers(0, 256, (3, 32, 32), dtype=np.uint8),
                np.full((3, 32, 32), 128, dtype=np.uint8)]
    fixtures.append(np.where(np.indices((32, 32))[0] > np.indices((32, 32))[1], 240, 16)
                    .astype(np.uint8)[None].repeat(3, axis=0))
    if samples:
        raw = Path(samples).read_bytes()
        fixtures.extend(np.frombuffer(raw, np.uint8).reshape(-1, 32, 32, 3).transpose(0, 3, 1, 2))
    results = []
    for rgb in fixtures:
        ref = evaluate(rgb, layers, False, False)
        check = evaluate(rgb, layers, False, True)
        error = float(np.max(np.abs(ref - check)))
        assert error < 1e-9
        a, b = [evaluate(rgb, layers, True, mode) for mode in (False, True)]
        wide = evaluate(rgb, layers, True, True, narrow=False)
        baseline = np.rint(255 * a.clip(0, 1))
        delta = np.abs(baseline - np.rint(255 * b.clip(0, 1)))
        wide_delta = np.abs(baseline - np.rint(255 * wide.clip(0, 1)))
        results.append(dict(controlMaxError=error, changedChannels=int(np.count_nonzero(delta)),
                            channels=delta.size, maxByteError=int(delta.max()),
                            wideChangedChannels=int(np.count_nonzero(wide_delta)),
                            wideMaxByteError=int(wide_delta.max())))
    return dict(weightsSha256=hashlib.sha256(data).hexdigest(),
                samplesSha256=hashlib.sha256(raw).hexdigest() if samples else None,
                weights=sum(w.size for w in matrices),
                zeros=sum(int(np.count_nonzero(w == 0)) for w in matrices),
                zeroKernels=sum(int(np.all(w.reshape(-1, 9) == 0, axis=1).sum()) for w in matrices),
                ranks=[int(np.linalg.matrix_rank(w)) for w in matrices],
                outputs=[len(w) for w in matrices], fixtures=results)


if __name__ == "__main__":
    data = Path("models/realesrgan/realesrgan-wgsl-weights.bin").read_bytes()
    print(json.dumps(analyze(data, sys.argv[1] if len(sys.argv) > 1 else None), indent=2))

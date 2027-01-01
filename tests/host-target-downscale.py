#!/usr/bin/env python3

import numpy as np

from host_helpers import http_upscale, make_frame, running_host


def box_sum_rows(pixels, dst_size):
    src_size = pixels.shape[0]
    starts = np.arange(dst_size, dtype=np.int64) * src_size
    ends = starts + src_size
    first = starts // dst_size
    span = int((-(-ends // dst_size) - first).max())
    total = np.zeros((dst_size, *pixels.shape[1:]), dtype=np.int64)
    for offset in range(span):
        row = first + offset
        overlap = np.minimum(ends, (row + 1) * dst_size) - np.maximum(starts, row * dst_size)
        weight = np.maximum(overlap, 0).reshape(-1, *[1] * (pixels.ndim - 1))
        total += pixels[np.minimum(row, src_size - 1)] * weight
    return total


def box_average_reference(rgba, src_w, src_h, dst_w, dst_h):
    src = np.frombuffer(rgba, dtype=np.uint8).reshape(src_h, src_w, 4)[..., :3]
    rows = box_sum_rows(src, dst_h)
    total = box_sum_rows(rows.swapaxes(0, 1), dst_w).swapaxes(0, 1)
    area = src_w * src_h
    out = np.full((dst_h, dst_w, 4), 255, dtype=np.uint8)
    out[..., :3] = (2 * total + area) // (2 * area)
    return out.tobytes()


def max_channel_diff(a, b):
    A = np.frombuffer(a, dtype=np.uint8).astype(np.int16)
    B = np.frombuffer(b, dtype=np.uint8).astype(np.int16)
    return int(np.abs(A - B).max())


def main():
    with running_host() as (_, hello):
        port = int(hello["httpPort"])
        token = hello["httpToken"]

        W, H = 640, 360
        frame = make_frame(W, H)
        full, fw, fh = http_upscale(port, token, frame, W, H)
        assert (fw, fh) == (2560, 1440), (fw, fh)
        print(f"[test] full 4x: {fw}x{fh} {len(full)} bytes")

        ident, iw, ih = http_upscale(port, token, frame, W, H, 2560, 1440)
        assert (iw, ih) == (2560, 1440) and ident == full, "tw/th at >=4x must be identity"
        print("[test] PASS identity: tw/th >= 4x returns the identical full frame")

        TW, TH = 1920, 1080
        small, sw, sh = http_upscale(port, token, frame, W, H, TW, TH)
        assert (sw, sh) == (TW, TH), (sw, sh)
        assert len(small) == TW * TH * 4
        print(f"[test] downscale: {sw}x{sh} {len(small)} bytes "
              f"({100 * len(small) / len(full):.0f}% of full payload)")
        ref = box_average_reference(full, fw, fh, TW, TH)
        diff = max_channel_diff(small, ref)
        print(f"[test] single-pass box diff vs reference: {diff}/255")
        assert diff <= 1, f"downscale differs from box reference by {diff}"

        TW2, TH2 = 1707, 960
        small2, sw2, sh2 = http_upscale(port, token, frame, W, H, TW2, TH2)
        assert (sw2, sh2) == (TW2, TH2)
        ref2 = box_average_reference(full, fw, fh, TW2, TH2)
        diff2 = max_channel_diff(small2, ref2)
        print(f"[test] fractional-ratio box diff vs reference: {diff2}/255")
        assert diff2 <= 1, f"fractional downscale differs by {diff2}"

        W2, H2 = 1920, 1080
        big_frame = make_frame(W2, H2, salt=7)
        full_big, fbw, fbh = http_upscale(port, token, big_frame, W2, H2)
        assert (fbw, fbh) == (7680, 4320)
        small_big, sbw, sbh = http_upscale(port, token, big_frame, W2, H2, 2560, 1440)
        assert (sbw, sbh) == (2560, 1440)
        print(f"[test] tiled downscale: 7680x4320 -> {sbw}x{sbh} "
              f"({100 * len(small_big) / len(full_big):.0f}% of full payload)")
        ref_big = box_average_reference(full_big, fbw, fbh, 2560, 1440)
        diff_big = max_channel_diff(small_big, ref_big)
        print(f"[test] tiled box diff vs reference: {diff_big}/255")
        assert diff_big <= 1, f"tiled downscale differs from box reference by {diff_big}"

        small4, sw4, sh4 = http_upscale(port, token, big_frame, W2, H2, W2, H2)
        assert (sw4, sh4) == (W2, H2), (sw4, sh4)
        ref4 = box_average_reference(full_big, fbw, fbh, W2, H2)
        diff4 = max_channel_diff(small4, ref4)
        print(f"[test] per-tile GPU downscale (f=4) diff vs reference: {diff4}/255")
        assert diff4 <= 1, f"per-tile GPU downscale differs by {diff4}"

        print("[test] ALL PASS")


if __name__ == "__main__":
    main()

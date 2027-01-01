#!/usr/bin/env python3
import base64
import time
import urllib.request

from host_helpers import framed, http_upscale, make_frame, read_framed, running_host

W, H = 640, 360


def check_patch_history(port, token):
    url = f"http://127.0.0.1:{port}/upscale?w={W}&h={H}&tw={2 * W}&th={2 * H}"
    pixels = bytearray(bytes([100, 110, 120, 255]) * W * H)

    def send(base=None):
        headers = {"X-AniWebScale-Token": token}
        if base:
            headers["X-Frame-Base"] = base
        request = urllib.request.Request(url, data=pixels, headers=headers)
        with urllib.request.urlopen(request, timeout=300) as response:
            return response.headers, response.read()

    headers, original = send()
    base = headers.get("X-Frame-Id")
    if not base:
        print("[test] SKIP: host did not advertise incremental updates")
        return
    pixels[(140 * W + 279) * 4] = 210
    send(base)
    pixels[(174 * W + 335) * 4] = 210
    headers, patch = send(base)
    revision, x, y, width, height = map(int, headers["X-Frame-Patch"].split(","))
    assert revision == int(base)
    assert len(patch) == width * height * 4 < len(original)
    restored = bytearray(original)
    stride = width * 4
    for row in range(height):
        offset = ((y + row) * 2 * W + x) * 4
        restored[offset:offset + stride] = patch[row * stride:(row + 1) * stride]
    _, full = send()
    assert restored == full, "multi-revision patch differs from full output"
    print(f"[test] PASS: multi-revision patch matches full output ({len(patch)}/{len(full)} bytes)")


def main():
    with running_host() as (proc, hello):
        print("[test] hello:", {k: hello.get(k) for k in ("type", "httpPort")})
        assert hello.get("type") == "ready", hello
        port = int(hello["httpPort"])
        token = hello["httpToken"]
        assert port > 0, "no http port advertised"

        framed(proc, {"type": "capabilities", "protocolVersion": 4, "requestId": "c1"})
        caps = read_framed(proc.stdout)
        assert caps.get("realesrganHttp") is True, caps
        print(f"[test] capabilities: realesrganHttp=true port={port}")

        frame = make_frame(W, H)

        t0 = time.perf_counter()
        http_out, out_w, out_h = http_upscale(port, token, frame, W, H, timeout=300)
        t_http = (time.perf_counter() - t0) * 1000
        print(f"[test] http upscale: {out_w}x{out_h} {len(http_out)} bytes in {t_http:.1f} ms")
        assert (out_w, out_h) == (W * 4, H * 4)
        assert len(http_out) == (W * 4) * (H * 4) * 4

        framed(proc, {
            "type": "realesrganUpscale", "protocolVersion": 4, "requestId": "u1",
            "width": W, "height": H, "data": base64.b64encode(frame).decode(),
            "fp16": True,
        })
        result = read_framed(proc.stdout)
        assert result.get("type") == "realesrganResult", result
        stdin_out = base64.b64decode(result["data"])
        print(f"[test] stdin b64 upscale: {result['width']}x{result['height']} in {result['timeMs']:.1f} ms")
        assert stdin_out == http_out, "HTTP and stdin outputs differ"
        print("[test] PASS: outputs byte-identical between transports")

        again, _, _ = http_upscale(port, token, frame, W, H, timeout=300)
        assert again == http_out
        print("[test] PASS: repeat request identical")
        check_patch_history(port, token)


if __name__ == "__main__":
    main()

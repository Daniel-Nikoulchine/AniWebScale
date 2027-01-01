from contextlib import contextmanager
import json
import struct
import sys
import subprocess
import urllib.request

import numpy as np


def host_binary():
    return sys.argv[1] if len(sys.argv) > 1 else "native/linux-host/build/aniwebscale-ncnn-host"


def framed(proc, obj):
    data = json.dumps(obj).encode()
    proc.stdin.write(struct.pack("<I", len(data)) + data)
    proc.stdin.flush()


def read_framed(stream):
    header = b""
    while len(header) < 4:
        chunk = stream.read(4 - len(header))
        if not chunk:
            raise RuntimeError("host closed stdout")
        header += chunk
    (length,) = struct.unpack("<I", header)
    data = b""
    while len(data) < length:
        chunk = stream.read(length - len(data))
        if not chunk:
            raise RuntimeError("host closed stdout mid-message")
        data += chunk
    return json.loads(data)


def make_frame(w, h, salt=0):
    x = np.arange(w, dtype=np.int64)
    y = np.arange(h, dtype=np.int64)[:, None]
    frame = np.empty((h, w, 4), dtype=np.uint8)
    frame[..., 0] = (x * 3 + salt) & 0xFF
    frame[..., 1] = (y * 5 + salt) & 0xFF
    frame[..., 2] = ((x + y) * 7 + salt) & 0xFF
    frame[..., 3] = 255
    return frame.tobytes()


def http_upscale(port, token, frame, w, h, tw=0, th=0, *, timeout=600):
    query = f"token={token}&w={w}&h={h}"
    if tw and th:
        query += f"&tw={tw}&th={th}"
    url = f"http://127.0.0.1:{port}/upscale?{query}"
    req = urllib.request.Request(url, data=frame, method="POST",
                                 headers={"Content-Type": "text/plain"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        out = resp.read()
        out_w = int(resp.headers["X-Frame-Width"])
        out_h = int(resp.headers["X-Frame-Height"])
    return out, out_w, out_h


@contextmanager
def running_host():
    proc = subprocess.Popen([host_binary(), "--idle-timeout", "0"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE)
    try:
        framed(proc, {"type": "hello", "protocolVersion": 4, "requestId": "h1"})
        hello = read_framed(proc.stdout)
        yield proc, hello
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)
        err = proc.stderr.read().decode(errors="replace")
        print("[host stderr]", "\n[host stderr] ".join(err.strip().splitlines()[-6:]))


#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>

namespace aniwebscale {

struct FrameUpdate {
    uint64_t id = 0;
    int x = 0, y = 0, width = 0, height = 0;
};

inline size_t alignedFrameBytes(size_t bytes) {
    return (bytes + 15u) & ~(size_t)15u;
}

constexpr long long kTiledPixelThreshold = (long long)1280 * 720;

inline bool isTiledFrame(int width, int height) {
    return (long long)width * height > kTiledPixelThreshold;
}

inline int planTileDownscaleFactor(int width, int height,
                                   int target_w, int target_h,
                                   int out_w, int out_h,
                                   int tile, int pad, int scale) {
    const bool downscale = target_w > 0 && target_h > 0
        && (target_w < out_w || target_h < out_h);
    if (!downscale || out_w % target_w != 0 || out_h % target_h != 0) return 0;
    const int fw = out_w / target_w, fh = out_h / target_h;
    if (fw != fh || fw <= 1) return 0;
    const int f = fw;
    for (int ty = 0; ty < height; ty += tile) {
        const int cy1 = std::min(ty + tile, height);
        const int ey0 = std::max(0, ty - pad), ey1 = std::min(height, cy1 + pad);
        if ((ey0 * scale) % f != 0 || ((ty - ey0) * scale) % f != 0
            || ((cy1 - ty) * scale) % f != 0 || ((ey1 - ey0) * scale) % f != 0) return 0;
    }
    for (int tx = 0; tx < width; tx += tile) {
        const int cx1 = std::min(tx + tile, width);
        const int ex0 = std::max(0, tx - pad), ex1 = std::min(width, cx1 + pad);
        if ((ex0 * scale) % f != 0 || ((tx - ex0) * scale) % f != 0
            || ((cx1 - tx) * scale) % f != 0 || ((ex1 - ex0) * scale) % f != 0) return 0;
    }
    return f;
}

}

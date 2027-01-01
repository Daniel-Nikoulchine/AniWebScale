
#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>

namespace aniwebscale {

struct FrameUpdate {
    uint64_t id = 0;
    int x = 0, y = 0, width = 0, height = 0;
    uint64_t base = 0;
    double queue_ms = 0;
    double gpu_ms = 0;
    bool fp16_storage = false;
};

class FrameHistory {
public:
    void record(FrameUpdate& update, uint64_t base) {
        if (!update.id) return;
        history_[update.id % history_.size()] = update;
        if (!base || base >= update.id || update.id - base > history_.size()) return;
        for (auto id = update.id - 1; id > base; --id) {
            const auto& prior = history_[id % history_.size()];
            if (prior.id != id || !prior.width || !prior.height) return;
            const int right = std::max(update.x + update.width, prior.x + prior.width);
            const int bottom = std::max(update.y + update.height, prior.y + prior.height);
            update.x = std::min(update.x, prior.x);
            update.y = std::min(update.y, prior.y);
            update.width = right - update.x;
            update.height = bottom - update.y;
        }
        update.base = base;
    }

private:
    std::array<FrameUpdate, 8> history_{};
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

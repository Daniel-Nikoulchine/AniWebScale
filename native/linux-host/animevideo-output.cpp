#include "animevideo-output.h"

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <fstream>

#include "animevideo_output.comp.hex.h"
#include "frame-plan.h"

namespace aniwebscale {

bool AnimeVideoOutput::init(const std::string& param_path) {
    std::ifstream graph(param_path, std::ios::binary);
    if (!graph) return false;
    constexpr uint64_t animevideo_v3_x4_graph = 0x36739866c49fb320ull;
    uint64_t hash = 14695981039346656037ull;
    char c;
    while (graph.get(c)) hash = (hash ^ static_cast<unsigned char>(c)) * 1099511628211ull;
    if (!graph.eof() || hash != animevideo_v3_x4_graph) return false;
    pipeline_.set_local_size_xyz(16, 8, 1);
    std::vector<ncnn::vk_specialization_type> specs(1);
    specs[0].i = 0;
    return pipeline_.create(animevideo_output_comp_data, sizeof(animevideo_output_comp_data), specs) == 0;
}

AnimeVideoRegion AnimeVideoOutput::plan(const unsigned char* rgba, int width, int height, int tw, int th) {
    const AnimeVideoRegion full{0, 0, width, height, 0, 0, tw, th};
    const bool reusable = width_ == width && height_ == height && output.w == tw && output.h == th;
    width_ = 0;
    if (!reusable) return full;

    const int stride = width * 4;
    int top = 0, bottom = height;
    auto same = [&](int y) {
        return std::memcmp(rgba + y * stride, previous_.data() + y * stride, stride) == 0;
    };
    while (top < bottom && same(top)) ++top;
    if (top == bottom) return full;
    while (bottom > top && same(bottom - 1)) --bottom;
    int left = width, right = 0;
    for (int y = top; y < bottom && (left || right < width); ++y) {
        const auto* a = reinterpret_cast<const uint32_t*>(rgba + y * stride);
        const auto* b = reinterpret_cast<const uint32_t*>(previous_.data() + y * stride);
        int x = 0;
        while (x < left && a[x] == b[x]) ++x;
        left = x;
        x = width;
        while (x > right && a[x - 1] == b[x - 1]) --x;
        right = x;
    }

    constexpr int radius = 1 + 17 * 4;
    const int x0 = std::max(0, left - 2 * radius - 4) & ~3;
    const int y0 = std::max(0, top - 2 * radius - 4) & ~3;
    const int x1 = std::min(width, (right + 2 * radius + 7) & ~3);
    const int y1 = std::min(height, (bottom + 2 * radius + 7) & ~3);
    if ((x1 - x0) * (y1 - y0) * 4 >= width * height * 3) return full;
    const auto start = [](int v, int size, int target) {
        return std::max(0, (v - radius) * target / size - 1);
    };
    const auto end = [](int v, int size, int target) {
        return std::min(target, ((v + radius) * target + size - 1) / size + 1);
    };
    return {x0, y0, x1 - x0, y1 - y0,
            start(left, width, tw), start(top, height, th),
            end(right, width, tw), end(bottom, height, th)};
}

const unsigned char* AnimeVideoOutput::input(const unsigned char* rgba, int width, const AnimeVideoRegion& region) {
    if (region.width == width) return rgba + region.y * width * 4;
    const int bytes = region.width * 4;
    patch_.resize(alignedFrameBytes(size_t(bytes) * region.height));
    for (int y = 0; y < region.height; ++y) {
        std::memcpy(patch_.data() + y * bytes, rgba + ((region.y + y) * width + region.x) * 4, bytes);
    }
    return patch_.data();
}

uint64_t AnimeVideoOutput::commit(const unsigned char* rgba, int width, int height) {
    previous_.assign(rgba, rgba + width * height * 4);
    width_ = width;
    height_ = height;
    return ++revision_;
}

}

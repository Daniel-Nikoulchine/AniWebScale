#include "tiled-composer.h"

#include <algorithm>
#include <condition_variable>
#include <cstring>
#include <functional>
#include <mutex>
#include <thread>
#include <vector>

#include "box-downscale.h"
#include "frame-plan.h"
#include "gpu-frame.h"

namespace aniwebscale {
namespace {
class RowPool {
public:
    RowPool() {
        const unsigned hw = std::thread::hardware_concurrency();
        count_ = std::max(1, std::min<int>((int)(hw ? hw : 1), 8));
        if (count_ <= 1) return;
        workers_.reserve((size_t)count_);
        for (int index = 0; index < count_; ++index) {
            workers_.emplace_back([this, index]() { worker(index); });
        }
    }

    ~RowPool() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stop_ = true;
            generation_ += 1;
        }
        start_.notify_all();
        for (auto& worker : workers_) worker.join();
    }

    void run(int rows, std::function<void(int, int)> job) {
        if (count_ <= 1 || rows <= 1) {
            job(0, rows);
            return;
        }
        std::unique_lock<std::mutex> lock(mutex_);
        job_ = std::move(job);
        rows_ = rows;
        remaining_ = count_;
        generation_ += 1;
        start_.notify_all();
        done_.wait(lock, [&]() { return remaining_ == 0; });
        job_ = nullptr;
    }

private:
    void worker(int index) {
        uint64_t seen = 0;
        for (;;) {
            std::function<void(int, int)> job;
            int rows = 0;
            {
                std::unique_lock<std::mutex> lock(mutex_);
                start_.wait(lock, [&]() { return stop_ || generation_ != seen; });
                if (stop_) return;
                seen = generation_;
                job = job_;
                rows = rows_;
            }
            const int begin = rows * index / count_;
            const int end = rows * (index + 1) / count_;
            if (begin < end) job(begin, end);
            {
                std::lock_guard<std::mutex> lock(mutex_);
                remaining_ -= 1;
                if (remaining_ == 0) done_.notify_one();
            }
        }
    }

    int count_ = 1;
    std::vector<std::thread> workers_;
    std::mutex mutex_;
    std::condition_variable start_;
    std::condition_variable done_;
    std::function<void(int, int)> job_;
    int rows_ = 0;
    int remaining_ = 0;
    uint64_t generation_ = 0;
    bool stop_ = false;
};

RowPool& rowPool() {
    static RowPool pool;
    return pool;
}
}

bool TiledComposer::compose(GpuRuntime& runtime, const unsigned char* rgba,
                            int width, int height, int target_w, int target_h,
                            std::vector<unsigned char>& out, int& out_w, int& out_h,
                            std::string& err_msg, bool wantSrvgg, std::string* err_stage) {
    auto set_stage = [&](const char* stage) {
        if (err_stage != nullptr) *err_stage = stage;
    };
    const int TILE = 642, PAD = 33, scale = 4;
    out_w = width * scale; out_h = height * scale;
    const bool downscale = target_w > 0 && target_h > 0
        && (target_w < out_w || target_h < out_h);
    const int tile_ds_factor = planTileDownscaleFactor(
        width, height, target_w, target_h, out_w, out_h, TILE, PAD, scale);
    if (tile_ds_factor > 0) {
        set_stage("tile");
        const int f = tile_ds_factor;
        const int ds_w = out_w / f, ds_h = out_h / f;
        if (out.size() != (size_t)ds_w * ds_h * 4) out.resize((size_t)ds_w * ds_h * 4);
        unsigned char* ds_dst = out.data();
        for (int ty = 0; ty < height; ty += TILE) {
            for (int tx = 0; tx < width; tx += TILE) {
                int cx0 = tx, cy0 = ty;
                int cx1 = std::min(tx + TILE, width), cy1 = std::min(ty + TILE, height);
                int ex0 = std::max(0, cx0 - PAD), ey0 = std::max(0, cy0 - PAD);
                int ex1 = std::min(width, cx1 + PAD), ey1 = std::min(height, cy1 + PAD);
                int ew = ex1 - ex0, eh = ey1 - ey0;
                const size_t tile_need = (size_t)ew * eh * 4;
                const size_t tile_alloc = alignedFrameBytes(tile_need);
                if (tile_input_.size() < tile_alloc) tile_input_.resize(tile_alloc);
                unsigned char* tile = tile_input_.data();
                for (int y = 0; y < eh; ++y) {
                    memcpy(tile + (size_t)y * ew * 4,
                           rgba + ((size_t)(ey0 + y) * width + ex0) * 4,
                           (size_t)ew * 4);
                }
                const int dtw = (ew * scale) / f, dth = (eh * scale) / f;
                GpuFrameOutcome outcome;
                if (!run_gpu_frame(runtime, tile, ew, eh, dtw, dth,
                                   false, wantSrvgg, false, 0, 0, tile_downscaled_, outcome)) {
                    err_msg = outcome.error.empty() ? "tile failed" : outcome.error;
                    set_stage("tile");
                    return false;
                }
                const int tw = outcome.out_w;
                const int gx0 = (cx0 * scale) / f, gy0 = (cy0 * scale) / f;
                const int ox = ((cx0 - ex0) * scale) / f, oy = ((cy0 - ey0) * scale) / f;
                const int cw = ((cx1 - cx0) * scale) / f, ch = ((cy1 - cy0) * scale) / f;
                const unsigned char* src = tile_downscaled_.data();
                for (int y = 0; y < ch; ++y) {
                    memcpy(ds_dst + (((size_t)(gy0 + y) * ds_w) + gx0) * 4,
                           src + ((size_t)(oy + y) * tw + ox) * 4,
                           (size_t)cw * 4);
                }
            }
        }
        out_w = ds_w; out_h = ds_h;
        return true;
    }
    const int comp_w = out_w, comp_h = out_h;
    const size_t comp_bytes = (size_t)out_w * out_h * 4;
    if (tiled_output_.size() != comp_bytes) tiled_output_.resize(comp_bytes);
    unsigned char* comp = tiled_output_.data();
    for (int ty = 0; ty < height; ty += TILE) {
        for (int tx = 0; tx < width; tx += TILE) {
            int cx0 = tx, cy0 = ty;
            int cx1 = std::min(tx + TILE, width), cy1 = std::min(ty + TILE, height);
            int ex0 = std::max(0, cx0 - PAD), ey0 = std::max(0, cy0 - PAD);
            int ex1 = std::min(width, cx1 + PAD), ey1 = std::min(height, cy1 + PAD);
            int ew = ex1 - ex0, eh = ey1 - ey0;
            const size_t tile_need = (size_t)ew * eh * 4;
            const size_t tile_alloc = alignedFrameBytes(tile_need);
            if (tile_input_.size() < tile_alloc) tile_input_.resize(tile_alloc);
            unsigned char* tile = tile_input_.data();
            for (int y = 0; y < eh; ++y) {
                memcpy(tile + (size_t)y * ew * 4,
                       rgba + ((size_t)(ey0 + y) * width + ex0) * 4,
                       (size_t)ew * 4);
            }
            GpuFrameOutcome outcome;
            if (!run_gpu_frame(runtime, tile, ew, eh, 0, 0,
                               false, wantSrvgg, false, 0, 0, tile_output_, outcome)) {
                err_msg = outcome.error.empty() ? "tile failed" : outcome.error;
                set_stage("tile");
                return false;
            }
            const int tw = outcome.out_w;
            int owx0 = (cx0 - ex0) * scale, owy0 = (cy0 - ey0) * scale;
            int core_w = (cx1 - cx0) * scale, core_h = (cy1 - cy0) * scale;
            int ox = cx0 * scale, oy = cy0 * scale;
            const unsigned char* tiled_out = tile_output_.data();
            for (int y = 0; y < core_h; ++y) {
                memcpy(comp + (((size_t)(oy + y) * out_w) + ox) * 4,
                       tiled_out + ((size_t)(owy0 + y) * tw + owx0) * 4,
                       (size_t)core_w * 4);
            }
        }
    }
    if (downscale) {
        const int nw = std::min(target_w, comp_w);
        const int nh = std::min(target_h, comp_h);
        std::vector<unsigned char> small((size_t)nw * nh * 4);
        auto downscale_rows = [&](int ry_begin, int ry_end) {
            boxDownscaleRgba8Rows(comp, comp_w, comp_h, small.data(), nw, nh,
                                  ry_begin, ry_end);
        };
        rowPool().run(nh, downscale_rows);
        out.swap(small);
        out_w = nw; out_h = nh;
    } else {
        out.swap(tiled_output_);
    }
    return true;
}

}

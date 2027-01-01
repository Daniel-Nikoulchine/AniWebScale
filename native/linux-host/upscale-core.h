
#pragma once

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <new>
#include <string>
#include <thread>
#include <vector>

#include "box-downscale.h"
#include "fp32-governor.h"
#include "frame-plan.h"
#include "gpu-frame.h"
#include "tiled-composer.h"
#include "gpu-runtime.h"
#include "srvgg-vulkan.h"

namespace aniwebscale {

class UpscaleCore {
public:
    UpscaleCore() = default;
    ~UpscaleCore() = default;
    UpscaleCore(const UpscaleCore&) = delete;
    UpscaleCore& operator=(const UpscaleCore&) = delete;

    bool init_device() { return runtime_.init_device(); }

    void load_pipeline_cache(const std::string& path, const std::string& cache_dir) {
        runtime_.load_pipeline_cache(path, cache_dir);
    }

    bool load_models(const UpscaleCoreConfig& cfg) { return runtime_.load_models(cfg); }

    bool run_upscale(const unsigned char* rgba, int width, int height,
                     int target_w, int target_h,
                     std::vector<unsigned char>& out, int& out_w, int& out_h,
                     std::string& err_msg, const std::string& engine = "",
                     std::string* err_stage = nullptr, FrameUpdate* update = nullptr) {
        in_flight_.fetch_add(1, std::memory_order_relaxed);
        note_activity();
        InFlightGuard in_flight_guard{*this};
        const auto queued = std::chrono::steady_clock::now();
        std::lock_guard<std::mutex> lock(upscale_mutex_);
        const auto waited = std::chrono::steady_clock::now() - queued;
        const auto base = update ? update->base : 0;
        if (err_stage != nullptr && err_stage->empty()) *err_stage = "upload";
        bool ok = false;
        try {
            ok = run_upscale_impl(rgba, width, height, target_w, target_h,
                                  out, out_w, out_h, err_msg, engine, err_stage, update);
        } catch (const std::bad_alloc&) {
            err_msg = "out of memory for frame staging";
            ok = false;
        }
        if (ok && update) {
            history_.record(*update, base);
            update->fp16_storage = runtime_.use_fp16();
            update->queue_ms = std::chrono::duration<double, std::milli>(waited).count();
        }
        if (ok) frames_served_.fetch_add(1, std::memory_order_relaxed);
        return ok;
    }

    void save_pipeline_cache(const std::string& path) { runtime_.save_pipeline_cache(path); }

    double warmup() {
        auto t0 = std::chrono::steady_clock::now();
        std::vector<unsigned char> rgba((size_t)320 * 240 * 4);
        for (int y = 0; y < 240; ++y)
            for (int x = 0; x < 320; ++x) {
                unsigned char* d = rgba.data() + (((size_t)y * 320) + x) * 4;
                d[0] = (unsigned char)((x * 3) & 0xff);
                d[1] = (unsigned char)((y * 5) & 0xff);
                d[2] = (unsigned char)(((x + y) * 7) & 0xff);
                d[3] = 255;
            }
        for (int i = 0; i < 2; ++i) {
            std::vector<unsigned char> out;
            int ow = 0, oh = 0;
            std::string err;
            const int tw = (i == 0) ? 0 : 320, th = (i == 0) ? 0 : 240;
            if (!run_upscale(rgba.data(), 320, 240, tw, th, out, ow, oh, err)) {
                fprintf(stderr, "[host] warmup frame %d failed: %s\n", i, err.c_str());
                break;
            }
        }
        const double ms = std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - t0).count();
        fprintf(stderr, "[host] session warmup done in %.1f ms\n", ms);
        return ms;
    }

    void shutdown() { runtime_.shutdown(); }

    static uint64_t now_ms() {
        return (uint64_t)std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
    }
    void note_activity() { last_activity_ms_.store(now_ms(), std::memory_order_relaxed); }
    uint64_t idle_ms() const { return now_ms() - last_activity_ms_.load(std::memory_order_relaxed); }
    uint64_t frames_served() const { return frames_served_.load(std::memory_order_relaxed); }
    bool busy() const { return in_flight_.load(std::memory_order_relaxed) > 0; }

    ncnn::VulkanDevice* device() const { return runtime_.device(); }
    ncnn::VkAllocator* blob_allocator() const { return runtime_.blob_allocator(); }
    ncnn::VkAllocator* staging_allocator() const { return runtime_.staging_allocator(); }
    uint32_t heap_budget_start_mb() const { return runtime_.heap_budget_start_mb(); }

private:

    bool run_upscale_impl(const unsigned char* rgba, int width, int height,
                          int target_w, int target_h,
                          std::vector<unsigned char>& out, int& out_w, int& out_h,
                          std::string& err_msg, const std::string& engine,
                          std::string* err_stage, FrameUpdate* update) {
        auto set_stage = [&](const char* stage) {
            if (err_stage != nullptr) *err_stage = stage;
        };
        set_stage("upload");
#if NCNN_VULKAN
        std::vector<unsigned char> small;
        bool gpu_pre_down2 = false;
        int full_w = 0, full_h = 0;
        if (runtime_.infer_div() == 2 && target_w > 0 && target_h > 0 && width >= 2 && height >= 2) {
            const int sw = (width + 1) / 2, sh = (height + 1) / 2;
            const bool small_tiled = isTiledFrame(sw, sh);
            if (runtime_.preproc_down2() != nullptr && !small_tiled) {
                gpu_pre_down2 = true;
                full_w = width;
                full_h = height;
                width = sw;
                height = sh;
            } else {
            small.assign((size_t)sw * sh * 4, 0);
            boxDownscaleRgba8(rgba, width, height, small.data(), sw, sh);
            rgba = small.data();
            width = sw;
            height = sh;
            }
        }
        {
            int nw = 0, nh = 0;
            const Fp32GovernorParams governor{runtime_.fp32_budget_ms(),
                                              runtime_.fp32_ms_per_px(),
                                              runtime_.fp32_min_scale()};
            if (!runtime_.use_fp16()
                && planFp32Governor(width, height, target_w, target_h, governor, nw, nh)) {
                fp32_scaled_.assign((size_t)nw * nh * 4, 0);
                boxDownscaleRgba8(rgba, width, height, fp32_scaled_.data(), nw, nh);
                rgba = fp32_scaled_.data();
                width = nw;
                height = nh;
            }
        }
        const bool tiled = isTiledFrame(width, height);
        const bool wantSrvgg = !engine.empty() ? (engine == "srvgg") : runtime_.use_srvgg_engine();

        if (!tiled) {
            GpuFrameOutcome outcome;
            if (!run_gpu_frame(runtime_, rgba, width, height, target_w, target_h,
                               true, wantSrvgg, gpu_pre_down2, full_w, full_h, out, outcome)) {
                err_msg = outcome.error;
                set_stage(outcome.stage.empty() ? "upload" : outcome.stage.c_str());
                return false;
            }
            out_w = outcome.out_w;
            out_h = outcome.out_h;
            if (update) *update = outcome.update;
            return true;
        }
        return tiled_composer_.compose(runtime_, rgba, width, height,
                                       target_w, target_h, out, out_w, out_h,
                                       err_msg, wantSrvgg, err_stage);
#else
        (void)rgba; (void)width; (void)height; (void)out; (void)out_w; (void)out_h;
        err_msg = "built without Vulkan support";
        return false;
#endif
    }

    FrameHistory history_;
    GpuRuntime runtime_;
    std::vector<unsigned char> fp32_scaled_;
    TiledComposer tiled_composer_;

    struct InFlightGuard {
        UpscaleCore& core;
        ~InFlightGuard() { core.in_flight_.fetch_sub(1, std::memory_order_relaxed); }
    };

    std::mutex upscale_mutex_;
    std::atomic<uint64_t> last_activity_ms_{now_ms()};
    std::atomic<uint64_t> frames_served_{0};
    std::atomic<int> in_flight_{0};
};

}

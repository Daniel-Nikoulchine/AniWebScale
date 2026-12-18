
#pragma once

#include <memory>
#include <cstdint>
#include <string>

#include "net.h"
#include "gpu.h"
#if NCNN_VULKAN
#include "pipelinecache.h"
#include "animevideo-output.h"
#include "animevideo-hidden.h"
#endif

namespace ncnn {
class Pipeline;
}
class SrvggVulkan;

namespace aniwebscale {

struct UpscaleCoreConfig {
    bool use_fp16 = true;
    bool use_int8 = false;
    bool use_srvgg_engine = false;
    int infer_div = 1;
    double fp32_budget_ms = 0.0;
    double fp32_ms_per_px = 3.0e-4;
    double fp32_min_scale = 0.5;
    std::string param_path;
    std::string bin_path;
    std::string int8_param;
    std::string int8_bin;
};

class GpuRuntime {
public:
    GpuRuntime() = default;
    ~GpuRuntime() = default;
    GpuRuntime(const GpuRuntime&) = delete;
    GpuRuntime& operator=(const GpuRuntime&) = delete;

    bool init_device();

    void load_pipeline_cache(const std::string& path, const std::string& cache_dir);

    bool load_models(const UpscaleCoreConfig& cfg);

    void save_pipeline_cache(const std::string& path);

    void shutdown();

    ncnn::VulkanDevice* device() const { return device_; }
    ncnn::VkAllocator* blob_allocator() const { return blob_; }
    ncnn::VkAllocator* staging_allocator() const { return staging_; }
    uint32_t heap_budget_start_mb() const { return heap_budget_start_mb_; }

    ncnn::Net& net() { return net_; }
    bool use_fp16() const { return use_fp16_; }
    bool use_srvgg_engine() const { return use_srvgg_engine_; }
    const std::string& srvgg_models_dir() const { return srvgg_models_dir_; }
    int infer_div() const { return infer_div_; }
    double fp32_budget_ms() const { return fp32_budget_ms_; }
    double fp32_ms_per_px() const { return fp32_ms_per_px_; }
    double fp32_min_scale() const { return fp32_min_scale_; }

#if NCNN_VULKAN
    const AnimeVideoHidden* hidden() const { return hidden_.get(); }
    AnimeVideoOutput* animevideo() const { return animevideo_.get(); }
    ncnn::Pipeline* postproc() const { return postproc_; }
    ncnn::Pipeline* preproc() const { return preproc_; }
    ncnn::Pipeline* postproc_f32() const { return postproc_f32_; }
    ncnn::Pipeline* preproc_f32() const { return preproc_f32_; }
    ncnn::Pipeline* preproc_down2() const { return preproc_down2_; }
#endif

    SrvggVulkan* ensure_srvgg();
    SrvggVulkan* srvgg() const { return srvgg_; }

private:
    void destroy_pipelines();

    static void report_device(const ncnn::VulkanDevice* dev);

    ncnn::VulkanDevice* device_ = nullptr;
    ncnn::Net net_;
    ncnn::VkAllocator* blob_ = nullptr;
    ncnn::VkAllocator* staging_ = nullptr;
#if NCNN_VULKAN
    std::unique_ptr<AnimeVideoHidden> hidden_;
    std::unique_ptr<AnimeVideoOutput> animevideo_;
    ncnn::Pipeline* postproc_ = nullptr;
    ncnn::Pipeline* preproc_ = nullptr;
    ncnn::Pipeline* postproc_f32_ = nullptr;
    ncnn::Pipeline* preproc_f32_ = nullptr;
    ncnn::Pipeline* preproc_down2_ = nullptr;
#endif
    SrvggVulkan* srvgg_ = nullptr;
    std::string srvgg_models_dir_;
    bool use_srvgg_engine_ = false;
    bool use_fp16_ = true;
    int infer_div_ = 1;
    double fp32_budget_ms_ = 0.0;
    double fp32_ms_per_px_ = 3.0e-4;
    double fp32_min_scale_ = 0.5;
    uint32_t heap_budget_start_mb_ = 0;
};

}

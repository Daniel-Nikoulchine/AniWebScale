
#include "gpu-frame.h"

#include <cstdio>
#include <cstring>

#include "frame-plan.h"
#include "srvgg-vulkan.h"

namespace aniwebscale {

#if NCNN_VULKAN
namespace {
class FrameOutputAllocator final : public ncnn::Allocator {
public:
    explicit FrameOutputAllocator(std::vector<unsigned char>& target) : target_(target) {}
    void* fastMalloc(size_t size) override {
        target_.resize(size);
        return target_.data();
    }
    void fastFree(void*) override {}

private:
    std::vector<unsigned char>& target_;
};
}
bool run_gpu_frame(GpuRuntime& runtime, const unsigned char* rgba_src,
                   int iw, int ih, int fw, int fh,
                   bool allow_srvgg, bool want_srvgg,
                   bool pre_down2, int full_w, int full_h,
                   std::vector<unsigned char>& frame_out, GpuFrameOutcome& outcome) {
    auto set_stage = [&](const char* stage) { outcome.stage = stage; };
    ncnn::Option opt = runtime.net().opt;
    opt.blob_vkallocator = runtime.blob_allocator();
    opt.workspace_vkallocator = runtime.blob_allocator();
    opt.staging_vkallocator = runtime.staging_allocator();

    const int width = iw, height = ih;
    const int target_w = fw > 0 ? fw : width * 4;
    const int target_h = fh > 0 ? fh : height * 4;
    const auto* original = rgba_src;
    auto* anime = allow_srvgg && !want_srvgg && !pre_down2 &&
        target_w >= width && target_h >= height && target_w <= width * 4 && target_h <= height * 4
        ? runtime.animevideo() : nullptr;
    AnimeVideoRegion region{};
    if (anime) {
        region = anime->plan(rgba_src, width, height, target_w, target_h);
        rgba_src = anime->input(rgba_src, width, region);
        iw = region.width;
        ih = region.height;
    }
    ncnn::VkCompute cmd(runtime.device());
#if NCNN_BENCHMARK
    const uint32_t first = runtime.net().layers().size() * 2;
    const bool timed = allow_srvgg && cmd.create_query_pool(first + 2) == 0;
    if (timed) cmd.record_write_timestamp(first);
#endif
    ncnn::Option topt = opt;
    const size_t act_elemsize = runtime.use_fp16() ? (size_t)2 : (size_t)4;
    ncnn::Pipeline* postproc = runtime.postproc();
    ncnn::VkMat rgba_gpu;
    ncnn::VkMat in_gpu_pre;
    ncnn::Mat tile_rgba_cpu;
    if (pre_down2) {
        tile_rgba_cpu = ncnn::Mat(full_w, full_h,
                                  const_cast<unsigned char*>(rgba_src),
                                  (size_t)4, 1);
        rgba_gpu.create(full_w, full_h, (size_t)4, 1, runtime.staging_allocator());
        if (!rgba_gpu.data) { outcome.error = "gpu upload alloc failed"; set_stage("upload"); return false; }
        memcpy(rgba_gpu.mapped_ptr(), rgba_src, (size_t)full_w * full_h * 4);
        rgba_gpu.allocator->flush(rgba_gpu.data);
        rgba_gpu.data->access_flags = VK_ACCESS_HOST_WRITE_BIT;
        rgba_gpu.data->stage_flags = VK_PIPELINE_STAGE_HOST_BIT;
        in_gpu_pre.create(iw, ih, 3, act_elemsize, 1, runtime.blob_allocator());
        std::vector<ncnn::VkMat> binds(2);
        binds[0] = rgba_gpu;
        binds[1] = in_gpu_pre;
        std::vector<ncnn::vk_constant_type> consts(5);
        consts[0].i = full_w;
        consts[1].i = full_h;
        consts[2].i = iw;
        consts[3].i = ih;
        consts[4].i = (int)in_gpu_pre.cstep;
        ncnn::VkMat disp; disp.w = iw; disp.h = ih; disp.c = 1;
        cmd.record_pipeline(runtime.preproc_down2(), binds, consts, disp);
    } else {
    tile_rgba_cpu = ncnn::Mat(iw, ih,
                              const_cast<unsigned char*>(rgba_src),
                              (size_t)4, 1);
    rgba_gpu.create(iw, ih, (size_t)4, 1, runtime.staging_allocator());
    if (!rgba_gpu.data) { outcome.error = "gpu upload alloc failed"; set_stage("upload"); return false; }
    memcpy(rgba_gpu.mapped_ptr(), rgba_src, (size_t)iw * ih * 4);
    rgba_gpu.allocator->flush(rgba_gpu.data);
    rgba_gpu.data->access_flags = VK_ACCESS_HOST_WRITE_BIT;
    rgba_gpu.data->stage_flags = VK_PIPELINE_STAGE_HOST_BIT;
    in_gpu_pre.create(iw, ih, 3, act_elemsize, 1, runtime.blob_allocator());
    if (!in_gpu_pre.data) { outcome.error = "gpu input alloc failed"; set_stage("upload"); return false; }
    ncnn::Pipeline* preproc = runtime.preproc();
    if (!preproc || !postproc) { outcome.error = "gpu pre/postproc pipeline unavailable"; set_stage("upload"); return false; }
    {
        std::vector<ncnn::VkMat> binds(2);
        binds[0] = rgba_gpu;
        binds[1] = in_gpu_pre;
        std::vector<ncnn::vk_constant_type> consts(3);
        consts[0].i = iw;
        consts[1].i = ih;
        consts[2].i = (int)in_gpu_pre.cstep;
        ncnn::VkMat disp; disp.w = iw; disp.h = ih; disp.c = 1;
        cmd.record_pipeline(preproc, binds, consts, disp);
    }
    }
    ncnn::VkMat out_gpu;
    bool srvggServed = false;
    bool srvggAttempted = false;
    if (allow_srvgg && want_srvgg && runtime.use_fp16()) {
        srvggAttempted = true;
        SrvggVulkan* srvgg = runtime.ensure_srvgg();
        std::string srvggErr;
        if (srvgg->ensure(runtime.srvgg_models_dir(), srvggErr)
            && srvgg->run(cmd, in_gpu_pre, iw, ih, out_gpu, topt, srvggErr)) {
            srvggServed = true;
            static bool loggedSrvgg = false;
            if (!loggedSrvgg) {
                loggedSrvgg = true;
                fprintf(stderr, "[srvgg] serving frames (ncnn fallback armed)\n");
            }
        } else {
            fprintf(stderr, "[srvgg] frame falls back to ncnn: %s\n", srvggErr.c_str());
        }
    }
    if (!srvggServed) {
        ncnn::Extractor ex = runtime.net().create_extractor();
        ex.set_blob_vkallocator(runtime.blob_allocator());
        ex.set_workspace_vkallocator(runtime.blob_allocator());
        ex.set_staging_vkallocator(runtime.staging_allocator());
        ex.input("data", in_gpu_pre);
        const bool fused = anime && runtime.hidden() && iw >= 24 && ih >= 24 &&
            runtime.hidden()->record(ex, cmd, topt, out_gpu);
        if (!fused && ex.extract(anime ? "105" : "output", out_gpu, cmd) != 0) { outcome.error = "extractor extract failed"; set_stage("upload"); return false; }
    }
    const int pw = anime ? target_w : (fw > 0 ? fw : out_gpu.w);
    const int ph = anime ? target_h : (fh > 0 ? fh : out_gpu.h);
    ncnn::VkMat transient;
    ncnn::VkMat& out_rgba_gpu = anime ? anime->output : transient;
    out_rgba_gpu.create(pw, ph, (size_t)4, 1, runtime.staging_allocator());
    if (!out_rgba_gpu.data) { outcome.error = "gpu output alloc failed"; set_stage("upload"); return false; }
    std::vector<ncnn::VkMat> binds{out_gpu, out_rgba_gpu};
    std::vector<ncnn::vk_constant_type> consts(anime ? 13 : 5);
    consts[0].i = anime ? width * 4 : out_gpu.w;
    consts[1].i = anime ? height * 4 : out_gpu.h;
    consts[2].i = out_gpu.cstep;
    consts[3].i = pw;
    consts[4].i = ph;
    ncnn::VkMat disp;
    disp.w = pw; disp.h = ph; disp.c = 1;
    if (anime) {
        if (out_gpu.elempack != 4 || out_gpu.elemsize != 8 || out_gpu.c != 12 ||
            out_gpu.w != iw || out_gpu.h != ih) {
            outcome.error = "unexpected AnimeVideo convolution layout";
            return false;
        }
        binds.push_back(in_gpu_pre);
        consts[5].i = in_gpu_pre.cstep;
        consts[6].i = iw;
        consts[7].i = region.x;
        consts[8].i = region.y;
        consts[9].i = region.left;
        consts[10].i = region.top;
        consts[11].i = region.right;
        consts[12].i = region.bottom;
        disp.w = region.right - region.left;
        disp.h = region.bottom - region.top;
        postproc = &anime->pipeline();
    }
    cmd.record_pipeline(postproc, binds, consts, disp);
#if NCNN_BENCHMARK
    if (timed) cmd.record_write_timestamp(first + 1);
#endif
    FrameOutputAllocator frame_allocator(frame_out);
    ncnn::Option download_opt = topt;
    download_opt.blob_allocator = &frame_allocator;
    ncnn::Mat dst;
    cmd.record_clone(out_rgba_gpu, dst, download_opt);
    if (cmd.submit_and_wait() != 0) {
        if (srvggAttempted) runtime.srvgg()->invalidateGpuWeights();
        outcome.error = "gpu submit failed";
        set_stage("submit");
        return false;
    }
    outcome.out_w = dst.w; outcome.out_h = dst.h;
    if (dst.data != frame_out.data() || outcome.out_w <= 0 || outcome.out_h <= 0
        || outcome.out_w != pw || outcome.out_h != ph) {
        outcome.error = !dst.data ? "gpu download failed" : "gpu postproc size mismatch";
        set_stage("submit");
        return false;
    }
    size_t need = (size_t)outcome.out_w * outcome.out_h * 4;
    frame_out.resize(need);
    if (anime) {
        outcome.update = {anime->commit(original, width, height), region.left, region.top,
                          region.right - region.left, region.bottom - region.top};
    }
#if NCNN_BENCHMARK
    if (timed) {
        std::vector<uint64_t> ticks(first + 2);
        if (cmd.get_query_pool_results(first, 2, ticks) == 0 && ticks[first + 1] > ticks[first])
            outcome.update.gpu_ms = (ticks[first + 1] - ticks[first]) * runtime.device()->info.timestamp_period() / 1e6;
    }
#endif
    return true;
}
#else
bool run_gpu_frame(GpuRuntime& runtime, const unsigned char* rgba_src,
                   int iw, int ih, int fw, int fh,
                   bool allow_srvgg, bool want_srvgg,
                   bool pre_down2, int full_w, int full_h,
                   std::vector<unsigned char>& frame_out, GpuFrameOutcome& outcome) {
    (void)runtime; (void)rgba_src; (void)iw; (void)ih; (void)fw; (void)fh;
    (void)allow_srvgg; (void)want_srvgg; (void)pre_down2; (void)full_w; (void)full_h;
    (void)frame_out;
    outcome.error = "built without Vulkan support";
    return false;
}
#endif

}

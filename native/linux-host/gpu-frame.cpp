
#include "gpu-frame.h"

#include <cstdio>
#include <cstring>

#include "frame-plan.h"
#include "srvgg-vulkan.h"

namespace aniwebscale {

#if NCNN_VULKAN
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

    ncnn::VkCompute cmd(runtime.device());
    ncnn::Option topt = opt;
    const size_t act_elemsize = runtime.use_fp16() ? (size_t)2 : (size_t)4;
    ncnn::Pipeline* postproc = runtime.use_fp16() ? runtime.postproc() : runtime.postproc_f32();
    ncnn::VkMat rgba_gpu;
    ncnn::VkMat in_gpu_pre;
    ncnn::Mat tile_rgba_cpu;
    if (pre_down2) {
        tile_rgba_cpu = ncnn::Mat(full_w, full_h,
                                  const_cast<unsigned char*>(rgba_src),
                                  (size_t)4, 1);
        rgba_gpu.create(full_w, full_h, (size_t)4, 1, runtime.blob_allocator());
        cmd.record_clone(tile_rgba_cpu, rgba_gpu, topt);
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
    rgba_gpu.create(iw, ih, (size_t)4, 1, runtime.blob_allocator());
    if (!rgba_gpu.data) { outcome.error = "gpu upload alloc failed"; set_stage("upload"); return false; }
    cmd.record_clone(tile_rgba_cpu, rgba_gpu, topt);
    in_gpu_pre.create(iw, ih, 3, act_elemsize, 1, runtime.blob_allocator());
    if (!in_gpu_pre.data) { outcome.error = "gpu input alloc failed"; set_stage("upload"); return false; }
    ncnn::Pipeline* preproc = runtime.use_fp16() ? runtime.preproc() : runtime.preproc_f32();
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
        int ret = ex.extract("output", out_gpu, cmd);
        if (ret != 0) { outcome.error = "extractor extract failed"; set_stage("upload"); return false; }
    }
    const int pw = fw > 0 ? fw : out_gpu.w;
    const int ph = fh > 0 ? fh : out_gpu.h;
    ncnn::VkMat out_rgba_gpu;
    out_rgba_gpu.create(pw, ph, (size_t)4, 1, runtime.blob_allocator());
    if (!out_rgba_gpu.data) { outcome.error = "gpu output alloc failed"; set_stage("upload"); return false; }
    {
        std::vector<ncnn::VkMat> binds(2);
        binds[0] = out_gpu;
        binds[1] = out_rgba_gpu;
        std::vector<ncnn::vk_constant_type> consts(5);
        consts[0].i = out_gpu.w;
        consts[1].i = out_gpu.h;
        consts[2].i = out_gpu.cstep;
        consts[3].i = pw;
        consts[4].i = ph;
        ncnn::VkMat disp; disp.w = pw; disp.h = ph; disp.c = 1;
        cmd.record_pipeline(postproc, binds, consts, disp);
    }
    ncnn::Mat dst;
    frame_out.resize(alignedFrameBytes((size_t)pw * ph * 4));
    dst = ncnn::Mat(pw, ph, frame_out.data(), (size_t)4, 1);
    cmd.record_clone(out_rgba_gpu, dst, topt);
    if (cmd.submit_and_wait() != 0) {
        if (srvggAttempted) runtime.srvgg()->invalidateGpuWeights();
        outcome.error = "gpu submit failed";
        set_stage("submit");
        return false;
    }
    outcome.out_w = dst.w; outcome.out_h = dst.h;
    if (!dst.data || outcome.out_w <= 0 || outcome.out_h <= 0
        || outcome.out_w != pw || outcome.out_h != ph) {
        outcome.error = !dst.data ? "gpu download failed" : "gpu postproc size mismatch";
        set_stage("submit");
        return false;
    }
    size_t need = (size_t)outcome.out_w * outcome.out_h * 4;
    frame_out.resize(need);
    memcpy(frame_out.data(), dst.data, need);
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

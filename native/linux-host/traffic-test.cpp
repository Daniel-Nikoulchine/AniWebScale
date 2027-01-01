#include "traffic-test.h"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <vector>

#include "command.h"
#include "pipeline.h"

#if NCNN_VULKAN
#include "srvgg_traffic.comp.hex.h"

namespace aniwebscale {

int run_traffic_test(ncnn::VulkanDevice* device, ncnn::VkAllocator* blob,
                     ncnn::VkAllocator* staging, const TrafficTestOptions& options) {
    const int width = options.width, height = options.height, iters = options.iterations;
    const auto pipe = std::make_unique<ncnn::Pipeline>(device);
    pipe->set_local_size_xyz(8, 8, 4);
    {
        std::vector<ncnn::vk_specialization_type> specs;
        if (pipe->create(srvgg_traffic_comp_data, sizeof(srvgg_traffic_comp_data), specs) != 0) {
            fprintf(stderr, "[traffic] pipeline creation failed\n");
            return 1;
        }
    }
    ncnn::VkMat actA;
    actA.create(width, height, 64, (size_t)2, 1, blob);
    ncnn::VkMat actB;
    actB.create(width, height, 64, (size_t)2, 1, blob);
    if (!actA.data || !actB.data) {
        fprintf(stderr, "[traffic] activation alloc failed\n");
        return 1;
    }
    const int stride = static_cast<int>(actA.cstep);
    ncnn::Option topt;
    topt.blob_vkallocator = blob;
    topt.workspace_vkallocator = blob;
    topt.staging_vkallocator = staging;
    std::vector<double> samples;
    samples.reserve((size_t)iters * 2);
    bool flip = false;
    double warmupMs = 0.0;
    for (int it = -1; it < iters; it++) {
        for (int half = 0; half < 2; half++) {
            const ncnn::VkMat& inMat = flip ? actB : actA;
            ncnn::VkMat& outMat = flip ? actA : actB;
            ncnn::VkCompute cmd(device);
            std::vector<ncnn::VkMat> binds(2);
            binds[0] = inMat;
            binds[1] = outMat;
            std::vector<ncnn::vk_constant_type> consts(3);
            consts[0].i = width;
            consts[1].i = height;
            consts[2].i = stride;
            ncnn::VkMat disp;
            disp.w = width;
            disp.h = height;
            disp.c = 64;
            cmd.record_pipeline(pipe.get(), binds, consts, disp);
            const auto t0 = std::chrono::steady_clock::now();
            if (cmd.submit_and_wait() != 0) {
                fprintf(stderr, "[traffic] submit failed at iter %d\n", it);
                return 1;
            }
            const auto t1 = std::chrono::steady_clock::now();
            const double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
            if (it < 0 && half == 0) warmupMs = ms;
            else if (it >= 0) samples.push_back(ms);
            flip = !flip;
        }
    }
    ncnn::Mat dst;
    {
        ncnn::VkCompute cmd(device);
        cmd.record_clone(flip ? actB : actA, dst, topt);
        if (cmd.submit_and_wait() != 0 || !dst.data) {
            fprintf(stderr, "[traffic] checksum download failed\n");
            return 1;
        }
    }
    std::sort(samples.begin(), samples.end());
    const double median = samples[samples.size() / 2];
    const double p95 = samples[(samples.size() * 95) / 100];
    const auto* words = static_cast<const uint16_t*>(dst.data);
    const size_t nwords = dst.total();
    const double bytesPerBoundary = 2.0 * 64 * width * height * 2;
    const double gbps = (bytesPerBoundary / 1e9) / (median / 1e3);
    printf("{\"w\":%d,\"h\":%d,\"channels\":64,\"bytesPerBoundary\":%.0f,"
           "\"iters\":%d,\"warmupMs\":%.3f,\"medianMs\":%.3f,\"p95Ms\":%.3f,"
           "\"gbps\":%.1f,\"fusionCeiling16Ms\":%.2f,"
           "\"check\":[\"0x%04x\",\"0x%04x\"]}\n",
           width, height, bytesPerBoundary, iters, warmupMs, median, p95,
           gbps, median * 16, words[0], words[nwords - 1]);
    return 0;
}

}
#endif

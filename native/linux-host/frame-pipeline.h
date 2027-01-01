#pragma once

#include <cstdio>
#include <memory>
#include <span>
#include <vector>

#include "pipeline.h"

namespace aniwebscale {

inline std::unique_ptr<ncnn::Pipeline> createFramePipeline(
    ncnn::VulkanDevice* device, std::span<const uint32_t> shader, const char* owner, const char* name) {
    auto pipeline = std::make_unique<ncnn::Pipeline>(device);
    pipeline->set_optimal_local_size_xyz(32, 32, 1);
    std::vector<ncnn::vk_specialization_type> specs(1);
    specs[0].i = 0;
    if (pipeline->create(shader.data(), shader.size_bytes(), specs) != 0) {
        fprintf(stderr, "[%s] failed to create %s pipeline\n", owner, name);
        return nullptr;
    }
    fprintf(stderr, "[%s] GPU %s ready\n", owner, name);
    return pipeline;
}

}

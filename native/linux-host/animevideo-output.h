#pragma once

#include <cstdint>
#include <string>
#include <vector>
#include "gpu.h"
#include "mat.h"
#include "pipeline.h"

namespace aniwebscale {

struct AnimeVideoRegion {
    int x, y, width, height;
    int left, top, right, bottom;
};

class AnimeVideoOutput {
public:
    explicit AnimeVideoOutput(ncnn::VulkanDevice* device) : pipeline_(device) {}
    bool init(const std::string& param_path);
    AnimeVideoRegion plan(const unsigned char* rgba, int width, int height, int tw, int th);
    const unsigned char* input(const unsigned char* rgba, int width, const AnimeVideoRegion& region);
    uint64_t commit(const unsigned char* rgba, int width, int height);
    ncnn::VkMat output;
    ncnn::Pipeline& pipeline() { return pipeline_; }

private:
    ncnn::Pipeline pipeline_;
    uint64_t revision_ = 0;
    int width_ = 0;
    int height_ = 0;
    std::vector<unsigned char> previous_;
    std::vector<unsigned char> patch_;
};

}

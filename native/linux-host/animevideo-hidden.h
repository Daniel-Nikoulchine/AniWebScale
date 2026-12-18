#pragma once

#include <array>
#include "net.h"
#include "pipeline.h"

namespace ncnn {
class Convolution_vulkan;
}

namespace aniwebscale {

class AnimeVideoHidden {
public:
    explicit AnimeVideoHidden(ncnn::VulkanDevice* device) : inverse_(device) {}
    bool init(const ncnn::Net& net);
    bool record(ncnn::Extractor& extractor, ncnn::VkCompute& cmd, const ncnn::Option& opt, ncnn::VkMat& output) const;

private:
    struct Stage {
        const ncnn::Convolution_vulkan* convolution;
        const ncnn::VkMat* slopes;
    };
    std::array<Stage, 17> stages_{};
    ncnn::Pipeline inverse_;
};

}

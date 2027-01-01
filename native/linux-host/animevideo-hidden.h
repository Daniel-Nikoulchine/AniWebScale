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
    explicit AnimeVideoHidden(ncnn::VulkanDevice* device) : device_(device), hidden_(device), last_(device) {}
    ~AnimeVideoHidden();
    bool init(const ncnn::Net& net);
    bool record(ncnn::Extractor& extractor, ncnn::VkCompute& cmd, const ncnn::Option& opt, ncnn::VkMat& output) const;

private:
    struct Stage {
        const ncnn::Convolution_vulkan* convolution = nullptr;
        const ncnn::VkMat* slopes = nullptr;
        ncnn::VkMat weights;
    };
    bool prepare_weights(const ncnn::Option& net_options);

    std::array<Stage, 17> stages_{};
    ncnn::VulkanDevice* device_;
    ncnn::VkAllocator* allocator_ = nullptr;
    ncnn::Pipeline hidden_;
    ncnn::Pipeline last_;
};

}

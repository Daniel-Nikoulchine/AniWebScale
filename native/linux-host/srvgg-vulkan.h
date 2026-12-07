#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace ncnn {
class Mat;
class Option;
class Pipeline;
class VkAllocator;
class VkCompute;
class VkMat;
class VulkanDevice;
}

struct SrvggConvLayer {
    int inCh = 0;
    int outCh = 0;
    int wBase = 0;
    int bBase = 0;
    int sBase = 0;
    int hasPrelu = 0;
};

class SrvggVulkan {
  public:
    SrvggVulkan(ncnn::VulkanDevice* device, ncnn::VkAllocator* blob, ncnn::VkAllocator* staging);
    ~SrvggVulkan();

    SrvggVulkan(const SrvggVulkan&) = delete;
    SrvggVulkan& operator=(const SrvggVulkan&) = delete;

    bool ensure(const std::string& modelsDir, std::string& err);
    bool ready() const { return ready_; }

    bool run(ncnn::VkCompute& cmd, const ncnn::VkMat& preprocOut, int width, int height,
             ncnn::VkMat& tailOut, const ncnn::Option& opt, std::string& err);

    void invalidateGpuWeights();

  private:
    bool loadWeights(const std::string& modelsDir, std::string& err);
    bool createPipelines(std::string& err);
    bool uploadWeights(ncnn::VkCompute& cmd, const ncnn::Option& opt, std::string& err);
    bool runTiled(ncnn::VkCompute& cmd, const ncnn::VkMat& preprocOut, int width, int height,
                  ncnn::VkMat& tailOut, const ncnn::Option& opt, std::string& err);

    ncnn::VulkanDevice* device_;
    ncnn::VkAllocator* blob_;
    ncnn::VkAllocator* staging_;
    bool weightsUnavailable_ = false;
    bool ready_ = false;
    std::vector<SrvggConvLayer> layers_;
    ncnn::Mat* weightsCpu_ = nullptr;
    ncnn::VkMat* weightsGpu_ = nullptr;
    ncnn::VkMat* dummy_ = nullptr;
    ncnn::Pipeline* convPipe_ = nullptr;
    ncnn::Pipeline* tiledPipe_ = nullptr;
    ncnn::Pipeline* tailPipe_ = nullptr;
    bool useTiled_ = false;
};

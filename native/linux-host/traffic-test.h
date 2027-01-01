#pragma once

#include "gpu.h"
#include "host-options.h"

#if NCNN_VULKAN
namespace aniwebscale {

int run_traffic_test(ncnn::VulkanDevice* device, ncnn::VkAllocator* blob,
                     ncnn::VkAllocator* staging, const TrafficTestOptions& options);

}
#endif

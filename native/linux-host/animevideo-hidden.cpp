#include "animevideo-hidden.h"

#include <cstdint>

#include "animevideo_hidden.comp.hex.h"
#include "command.h"
#include "layer/vulkan/convolution_vulkan.h"
#include "layer/vulkan/prelu_vulkan.h"

namespace aniwebscale {

AnimeVideoHidden::~AnimeVideoHidden() {
    for (auto& stage : stages_) stage.weights.release();
    if (allocator_) device_->reclaim_blob_allocator(allocator_);
}

bool AnimeVideoHidden::init(const ncnn::Net& net) {
    const auto& layers = net.layers();
    if (layers.size() != 40) return false;
    for (size_t i = 0; i < stages_.size(); ++i) {
        const auto* conv = dynamic_cast<const ncnn::Convolution_vulkan*>(layers[4 + 2 * i]);
        const int channels = i == 16 ? 48 : 64;
        if (!conv || conv->num_output != channels || conv->activation_type || !conv->padding ||
            conv->use_cooperative_matrix || conv->weight_data_gpu_tm_winograd23.empty() ||
            conv->weight_data_gpu_tm_winograd23.total() * conv->weight_data_gpu_tm_winograd23.elemsize != 16u * 64 * channels * 2 ||
            conv->bias_data_gpu.empty() || conv->bias_data_gpu.total() * conv->bias_data_gpu.elemsize != 2u * channels) return false;
        stages_[i].convolution = conv;
        if (channels == 48) continue;
        const auto* activation = dynamic_cast<const ncnn::PReLU_vulkan*>(layers[5 + 2 * i]);
        if (!activation || activation->num_slope != 64 || activation->slope_data_gpu.empty() ||
            activation->slope_data_gpu.total() * activation->slope_data_gpu.elemsize != 128) return false;
        stages_[i].slopes = &activation->slope_data_gpu;
    }
    auto create = [](ncnn::Pipeline& pipeline, int activate) {
        std::vector<ncnn::vk_specialization_type> specs(1);
        specs[0].i = activate;
        pipeline.set_local_size_xyz(32, 1, 1);
        return pipeline.create(animevideo_hidden_comp_data, sizeof(animevideo_hidden_comp_data), specs) == 0;
    };
    return create(hidden_, 1) && create(last_, 0) && prepare_weights(net.opt);
}

bool AnimeVideoHidden::prepare_weights(const ncnn::Option& net_options) {
    allocator_ = device_->acquire_blob_allocator();
    auto* staging = device_->acquire_staging_allocator();
    ncnn::Option opt = net_options;
    opt.blob_vkallocator = opt.workspace_vkallocator = allocator_;
    opt.staging_vkallocator = staging;
    std::array<ncnn::Mat, 17> source, arranged;
    bool ok = false;
    {
        ncnn::VkCompute download(device_);
        for (size_t i = 0; i < stages_.size(); ++i) {
            ncnn::VkMat flat = stages_[i].convolution->weight_data_gpu_tm_winograd23;
            flat.dims = 1;
            flat.w = static_cast<int>(flat.total() * flat.elempack);
            flat.h = flat.d = flat.c = 1;
            flat.elempack = 1;
            flat.elemsize = 2;
            flat.cstep = flat.w;
            download.record_clone(flat, source[i], opt);
        }
        ok = download.submit_and_wait() == 0;
    }
    if (ok) {
        ncnn::VkCompute upload(device_);
        for (size_t i = 0; i < stages_.size(); ++i) {
            const int groups = stages_[i].convolution->num_output / 4;
            arranged[i].create(16 * 64 * groups * 4, (size_t)2, 1);
            const auto* from = static_cast<const uint16_t*>(source[i].data);
            auto* to = static_cast<uint16_t*>(arranged[i].data);
            for (int block = 0; block < groups * 16; ++block)
                for (int tap = 0; tap < 16; ++tap)
                    for (int lane = 0; lane < 16; ++lane) {
                        const int column_major_tap = (tap & 3) * 4 + (tap >> 2);
                        to[(block * 16 + tap) * 16 + (lane & 3) * 4 + (lane >> 2)] =
                            from[(column_major_tap * groups * 16 + block) * 16 + lane];
                    }
            upload.record_clone(arranged[i], stages_[i].weights, opt);
        }
        ok = upload.submit_and_wait() == 0;
    }
    device_->reclaim_staging_allocator(staging);
    return ok;
}

bool AnimeVideoHidden::record(ncnn::Extractor& extractor, ncnn::VkCompute& cmd, const ncnn::Option& opt,
                              ncnn::VkMat& output) const {
    ncnn::VkMat first;
    if (extractor.extract("56", first, cmd) != 0 || first.elempack != 4 || first.elemsize != 8 || first.c != 16)
        return false;
    const int w = first.w, h = first.h;
    std::array<ncnn::VkMat, 2> features;
    for (auto& feature : features) {
        if (stages_.front().convolution->padding->forward(first, feature, cmd, opt) != 0 ||
            feature.w != w + 2 || feature.h != h + 2 || feature.elempack != 4) return false;
    }
    ncnn::VkMat final(w, h, 12, (size_t)8, 4, opt.blob_vkallocator);
    if (final.empty()) return false;
    for (size_t i = 0; i < stages_.size(); ++i) {
        const auto& stage = stages_[i];
        const auto& input = features[i % 2];
        const auto& target = stage.slopes ? features[(i + 1) % 2] : final;
        std::vector<ncnn::vk_constant_type> constants(6);
        constants[0].i = w;
        constants[1].i = h;
        constants[2].i = input.cstep;
        constants[3].i = target.cstep;
        constants[4].i = target.w;
        constants[5].i = stage.slopes ? target.w + 1 : 0;
        ncnn::VkMat shape;
        shape.w = (w + 1) / 2;
        shape.h = (h + 1) / 2;
        shape.c = stage.convolution->num_output / 8;
        const auto& bias = stage.convolution->bias_data_gpu;
        cmd.record_pipeline(stage.slopes ? &hidden_ : &last_,
                            {input, target, stage.weights, bias, stage.slopes ? *stage.slopes : bias}, constants, shape);
    }
    output = final;
    return true;
}

}

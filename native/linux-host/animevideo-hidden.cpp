#include "animevideo-hidden.h"

#include "animevideo_hidden.comp.hex.h"
#include "command.h"
#include "layer/vulkan/convolution_vulkan.h"
#include "layer/vulkan/prelu_vulkan.h"

namespace aniwebscale {

bool AnimeVideoHidden::init(const ncnn::Net& net) {
    const auto& layers = net.layers();
    if (layers.size() != 40) return false;
    for (size_t i = 0; i < stages_.size(); ++i) {
        const auto* conv = dynamic_cast<const ncnn::Convolution_vulkan*>(layers[4 + 2 * i]);
        const int channels = i == 16 ? 48 : 64;
        if (!conv || conv->num_output != channels || conv->activation_type || !conv->padding ||
            !conv->pipeline_convolution_3x3s1d1_winograd43_transform_input ||
            !conv->pipeline_convolution_3x3s1d1_winograd43_gemm ||
            !conv->pipeline_convolution_3x3s1d1_winograd43_transform_output ||
            conv->bias_data_gpu.empty() || conv->bias_data_gpu.total() * conv->bias_data_gpu.elemsize != 2u * channels) return false;
        stages_[i].convolution = conv;
        if (channels == 48) continue;
        const auto* activation = dynamic_cast<const ncnn::PReLU_vulkan*>(layers[5 + 2 * i]);
        if (!activation || activation->num_slope != 64 || activation->slope_data_gpu.empty() ||
            activation->slope_data_gpu.total() * activation->slope_data_gpu.elemsize != 128) return false;
        stages_[i].slopes = &activation->slope_data_gpu;
    }
    inverse_.set_local_size_xyz(32, 1, 1);
    return inverse_.create(animevideo_hidden_comp_data, sizeof(animevideo_hidden_comp_data), {}) == 0;
}

static ncnn::VkMat dispatch(int width, int height, int groups) {
    ncnn::VkMat shape;
    shape.w = width;
    shape.h = height;
    shape.c = groups;
    return shape;
}

bool AnimeVideoHidden::record(ncnn::Extractor& extractor, ncnn::VkCompute& cmd, const ncnn::Option& opt,
                              ncnn::VkMat& output) const {
    ncnn::VkMat first, padded;
    if (extractor.extract("56", first, cmd) != 0 || first.elempack != 4 || first.elemsize != 8 || first.c != 16)
        return false;
    const int w = first.w, h = first.h;
    const int columns = (w + 3) / 4, rows = (h + 3) / 4, tiles = columns * rows;
    if (stages_.front().convolution->padding->forward(first, padded, cmd, opt) != 0 ||
        padded.w != w + 2 || padded.h != h + 2 || padded.elempack != 4) return false;
    ncnn::VkMat transformed(tiles, 1, 36 * 16, (size_t)8, 4, opt.workspace_vkallocator);
    ncnn::VkMat products(tiles, 1, 36 * 16, (size_t)8, 4, opt.workspace_vkallocator);
    ncnn::VkMat final(w, h, 12, (size_t)8, 4, opt.blob_vkallocator);
    if (transformed.empty() || products.empty() || final.empty()) return false;
    std::vector<ncnn::vk_constant_type> input(6), gemm(3), inverse(6);
    input[0].i = padded.w;
    input[1].i = padded.h;
    input[2].i = padded.cstep;
    input[3].i = transformed.cstep;
    input[4].i = columns;
    input[5].i = rows;
    gemm[0].i = transformed.cstep;
    gemm[1].i = tiles;
    gemm[2].i = products.cstep;
    inverse[0].i = products.cstep;
    inverse[1].i = columns;
    inverse[2].i = rows;
    inverse[3].i = w;
    inverse[4].i = h;
    inverse[5].i = padded.cstep;
    for (const auto& stage : stages_) {
        const auto& conv = *stage.convolution;
        cmd.record_pipeline(conv.pipeline_convolution_3x3s1d1_winograd43_transform_input,
                            {padded, transformed}, input, dispatch(columns, rows, 16));
        cmd.record_pipeline(conv.pipeline_convolution_3x3s1d1_winograd43_gemm,
                            {transformed, products, conv.weight_data_gpu_tm_winograd43},
                            gemm, dispatch((tiles + 3) / 4, conv.num_output / 4, 36));
        if (stage.slopes) {
            cmd.record_pipeline(&inverse_, {products, padded, conv.bias_data_gpu, *stage.slopes},
                                inverse, dispatch(columns, rows, 16));
        } else {
            inverse[5].i = final.cstep;
            cmd.record_pipeline(conv.pipeline_convolution_3x3s1d1_winograd43_transform_output,
                                {products, final, conv.bias_data_gpu}, inverse, dispatch(columns, rows, 12));
        }
    }
    output = final;
    return true;
}

}


#pragma once

#include <string>
#include <vector>

#include "gpu-runtime.h"

namespace aniwebscale {

class TiledComposer {
public:
    TiledComposer() = default;
    TiledComposer(const TiledComposer&) = delete;
    TiledComposer& operator=(const TiledComposer&) = delete;

    bool compose(GpuRuntime& runtime, const unsigned char* rgba,
                 int width, int height, int target_w, int target_h,
                 std::vector<unsigned char>& out, int& out_w, int& out_h,
                 std::string& err_msg, bool wantSrvgg, std::string* err_stage);

private:
    std::vector<unsigned char> tiled_output_;
    std::vector<unsigned char> tile_input_;
    std::vector<unsigned char> tile_output_;
    std::vector<unsigned char> tile_downscaled_;
};

}

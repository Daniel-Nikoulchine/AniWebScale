
#pragma once

#include <string>
#include <vector>

#include "gpu-runtime.h"
#include "frame-plan.h"

namespace aniwebscale {

struct GpuFrameOutcome {
    int out_w = 0;
    int out_h = 0;
    FrameUpdate update;
    std::string error;
    std::string stage;
};

bool run_gpu_frame(GpuRuntime& runtime, const unsigned char* rgba_src,
                   int iw, int ih, int fw, int fh,
                   bool allow_srvgg, bool want_srvgg,
                   bool pre_down2, int full_w, int full_h,
                   std::vector<unsigned char>& frame_out, GpuFrameOutcome& outcome);

}

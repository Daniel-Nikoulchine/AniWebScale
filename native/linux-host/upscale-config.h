#pragma once

#include <string>

namespace aniwebscale {

struct UpscaleCoreConfig {
    bool use_fp16 = true;
    bool use_int8 = false;
    bool use_srvgg_engine = false;
    int infer_div = 1;
    double fp32_budget_ms = 0.0;
    double fp32_ms_per_px = 3.0e-4;
    double fp32_min_scale = 0.5;
    std::string param_path;
    std::string bin_path;
    std::string int8_param;
    std::string int8_bin;
};

}

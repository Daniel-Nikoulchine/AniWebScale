
#pragma once

#include <algorithm>
#include <cmath>

namespace aniwebscale {

struct Fp32GovernorParams {
    double budget_ms = 0.0;
    double ms_per_px = 3.0e-4;
    double min_scale = 0.5;
};

inline bool planFp32Governor(int width, int height, int target_w, int target_h,
                             const Fp32GovernorParams& p, int& nw, int& nh) {
    if (!(p.budget_ms > 0 && target_w > 0 && target_h > 0)) return false;
    const long long full_px = (long long)width * height;
    if (!(full_px > 0 && full_px <= (long long)1280 * 720)) return false;
    const double budget_px = p.budget_ms / p.ms_per_px;
    double s = std::sqrt(budget_px / (double)full_px);
    if (s > 1.0) s = 1.0;
    if (s < p.min_scale) s = p.min_scale;
    nw = std::max(2, (int)std::lround((double)width * s));
    nh = std::max(2, (int)std::lround((double)height * s));
    return nw < width || nh < height;
}

}

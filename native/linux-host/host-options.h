#pragma once

#include <functional>
#include <optional>

#include "upscale-config.h"

namespace aniwebscale {

struct TrafficTestOptions {
    int width = 0;
    int height = 0;
    int iterations = 10;
};

struct HostOptions {
    UpscaleCoreConfig core;
    long idle_timeout_s = 90;
    bool warmup = true;
    std::optional<TrafficTestOptions> traffic_test;
};

struct HostOptionsResult {
    HostOptions options;
    std::optional<int> exit_code;
};

using EnvironmentLookup = std::function<const char*(const char*)>;

HostOptionsResult parse_host_options(int argc, const char* const* argv, const EnvironmentLookup& environment);

}

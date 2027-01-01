#include "host-options.h"

#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <string>

namespace aniwebscale {

namespace {

std::optional<long> parse_seconds(const char* text) {
    char* end = nullptr;
    const long value = std::strtol(text, &end, 10);
    if (end == text || *end != '\0' || value < 0) return std::nullopt;
    return value;
}

void apply_environment(HostOptions& options, const EnvironmentLookup& environment) {
    UpscaleCoreConfig& core = options.core;
    core.fp32_budget_ms = 44.0;
    if (const char* value = environment("ANIWEBSCALE_NO_FP16")) {
        core.use_fp16 = std::atoi(value) == 0;
        fprintf(stderr, "[host] ANIWEBSCALE_NO_FP16=%s -> fp16=%d\n", value, core.use_fp16);
    }
    if (const char* value = environment("ANIWEBSCALE_HOST_IDLE_TIMEOUT_S")) {
        if (const auto seconds = parse_seconds(value)) options.idle_timeout_s = *seconds;
        else fprintf(stderr, "[host] ignoring invalid ANIWEBSCALE_HOST_IDLE_TIMEOUT_S: %s\n", value);
    }
    if (const char* value = environment("ANIWEBSCALE_NCNN_INT8_PARAM")) core.int8_param = value;
    if (const char* value = environment("ANIWEBSCALE_NCNN_INT8_BIN")) core.int8_bin = value;
    if (const char* value = environment("ANIWEBSCALE_SRVGG_ENGINE")) {
        const std::string engine(value);
        core.use_srvgg_engine = engine == "srvgg" || engine == "1";
    }
    if (const char* value = environment("ANIWEBSCALE_INFER_DIV")) {
        core.infer_div = std::atoi(value) == 2 ? 2 : 1;
        fprintf(stderr, "[host] ANIWEBSCALE_INFER_DIV=%s -> div=%d\n", value, core.infer_div);
    }
    if (const char* value = environment("ANIWEBSCALE_FP32_BUDGET_MS")) {
        core.fp32_budget_ms = std::atof(value);
        fprintf(stderr, "[host] ANIWEBSCALE_FP32_BUDGET_MS=%s -> %.1f\n", value, core.fp32_budget_ms);
    }
    if (const char* value = environment("ANIWEBSCALE_FP32_MS_PER_PX")) core.fp32_ms_per_px = std::atof(value);
    if (const char* value = environment("ANIWEBSCALE_FP32_MIN_SCALE")) core.fp32_min_scale = std::atof(value);
    if (const char* value = environment("ANIWEBSCALE_NO_WARMUP")) options.warmup = std::atoi(value) == 0;
}

std::optional<int> apply_arguments(HostOptions& options, int argc, const char* const* argv) {
    UpscaleCoreConfig& core = options.core;
    for (int i = 1; i < argc; ++i) {
        const std::string argument = argv[i];
        const bool has_value = i + 1 < argc;
        if (argument == "--no-fp16") core.use_fp16 = false;
        else if (argument == "--fp16") core.use_fp16 = true;
        else if (argument == "--param" && has_value) core.param_path = argv[++i];
        else if (argument == "--bin" && has_value) core.bin_path = argv[++i];
        else if (argument == "--int8") core.use_int8 = true;
        else if (argument == "--no-int8") core.use_int8 = false;
        else if (argument == "--int8-param" && has_value) core.int8_param = argv[++i];
        else if (argument == "--int8-bin" && has_value) core.int8_bin = argv[++i];
        else if (argument == "--traffic-test" && i + 2 < argc) {
            TrafficTestOptions traffic;
            traffic.width = std::atoi(argv[++i]);
            traffic.height = std::atoi(argv[++i]);
            if (i + 1 < argc && argv[i + 1][0] != '-') traffic.iterations = std::atoi(argv[++i]);
            if (traffic.width <= 0 || traffic.height <= 0 || traffic.iterations <= 0) {
                fprintf(stderr, "[host] --traffic-test needs W H [ITERS>0]\n");
                return 1;
            }
            options.traffic_test = traffic;
        } else if (argument == "--idle-timeout" && has_value) {
            const auto seconds = parse_seconds(argv[++i]);
            if (!seconds) {
                fprintf(stderr, "[host] invalid --idle-timeout value: %s\n", argv[i]);
                return 1;
            }
            options.idle_timeout_s = *seconds;
        } else if (argument == "--help" || argument == "-h") {
            fprintf(stderr, "Usage: %s [--param FILE] [--bin FILE] [--fp16 | --no-fp16]\n"
                            "       [--int8 --int8-param FILE --int8-bin FILE]\n"
                            "       [--idle-timeout SECS] [--traffic-test W H [ITERS]]\n", argv[0]);
            return 0;
        }
    }
    return std::nullopt;
}

std::string find_model_file(const char* bundled, const char* override_path) {
    namespace fs = std::filesystem;
    if (override_path != nullptr && fs::exists(override_path)) return override_path;
    if (fs::exists(bundled)) return bundled;
    std::error_code error;
    fs::path directory = fs::read_symlink("/proc/self/exe", error).parent_path();
    if (error) return bundled;
    for (int level = 0; level < 5; ++level) {
        const fs::path candidate = directory / "../../models/realesrgan/ncnn" / fs::path(bundled).filename();
        if (fs::exists(candidate)) return candidate.string();
        directory = directory.parent_path();
    }
    return bundled;
}

}

HostOptionsResult parse_host_options(int argc, const char* const* argv, const EnvironmentLookup& environment) {
    HostOptionsResult result;
    apply_environment(result.options, environment);
    result.options.core.param_path = find_model_file(DEFAULT_PARAM_PATH, environment("ANIWEBSCALE_NCNN_PARAM"));
    result.options.core.bin_path = find_model_file(DEFAULT_BIN_PATH, environment("ANIWEBSCALE_NCNN_BIN"));
    result.exit_code = apply_arguments(result.options, argc, argv);
    return result;
}

}

#include <unistd.h>

#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <string>

#include "anime4k/native_error_codes.hpp"
#include "host-options.h"
#include "http-transport.h"
#include "native-messaging.h"
#include "process-tuning.h"
#include "request-handler.h"
#include "traffic-test.h"
#include "upscale-core.h"

namespace {

using namespace aniwebscale;

class CoreUpscaleHandler final : public UpscaleHandler {
public:
    explicit CoreUpscaleHandler(UpscaleCore& core) : core_(core) {}

    int handle_frame(const unsigned char* rgba_in, int width, int height,
                     int target_w, int target_h,
                     std::vector<unsigned char>& out, int& out_w, int& out_h,
                     std::string& err, std::string& err_stage,
                     const std::string& engine, FrameUpdate& update) override {
        const bool ok = core_.run_upscale(rgba_in, width, height, target_w, target_h,
                                          out, out_w, out_h, err, engine, &err_stage, &update);
        if (ok) core_.note_activity();
        return ok ? 0 : 1;
    }

private:
    UpscaleCore& core_;
};

std::string pipeline_cache_dir() {
    if (const char* cache_home = std::getenv("XDG_CACHE_HOME")) return std::string(cache_home) + "/aniwebscale";
    const char* home = std::getenv("HOME");
    return std::string(home != nullptr ? home : "/tmp") + "/.cache/aniwebscale";
}

bool has_required_models(const UpscaleCoreConfig& config) {
    fprintf(stderr, "[host] param=%s\n[host] bin=%s fp16=%d int8=%d\n",
            config.param_path.c_str(), config.bin_path.c_str(), config.use_fp16, config.use_int8);
    if (!config.use_int8) return true;
    if (config.int8_param.empty() || config.int8_bin.empty()
        || !std::filesystem::exists(config.int8_param) || !std::filesystem::exists(config.int8_bin)) {
        fprintf(stderr, "[host] --int8 needs existing --int8-param/--int8-bin files "
                        "(run native/spike/calibrate-ncnn-int8.sh first)\n");
        return false;
    }
    fprintf(stderr, "[host] int8 param=%s\n[host] int8 bin=%s\n",
            config.int8_param.c_str(), config.int8_bin.c_str());
    return true;
}

void start_transport(HttpTransport& transport) {
    std::string error;
    if (transport.start(error)) {
        fprintf(stderr, "[host] http transport ready on 127.0.0.1:%d\n", transport.port());
    } else {
        fprintf(stderr, "[host] http transport FAILED: %s (stdin b64/shm paths still work)\n", error.c_str());
    }
}

void log_idle_exit(const UpscaleCore& core) {
    fprintf(stderr, "[host] idle timeout after %llu ms (%llu frames served): exiting, browser re-spawns on next frame\n",
            static_cast<unsigned long long>(core.idle_ms()),
            static_cast<unsigned long long>(core.frames_served()));
    fprintf(stderr, "[host] heap budget at idle exit=%u MB (start=%u MB)\n",
            core.device()->get_heap_budget(), core.heap_budget_start_mb());
}

enum class IdleWait { Readable, Exit };

IdleWait wait_for_request(const NativeMessagePipe& pipe, const UpscaleCore& core,
                          uint64_t idle_budget_ms, uint64_t& read_deadline_ms) {
    constexpr uint64_t BUSY_RECHECK_MS = 1000;
    for (;;) {
        const uint64_t idle_ms = core.idle_ms();
        const bool expired = idle_ms >= idle_budget_ms;
        if (expired && !core.busy()) {
            log_idle_exit(core);
            return IdleWait::Exit;
        }
        const uint64_t remaining_ms = expired ? BUSY_RECHECK_MS : idle_budget_ms - idle_ms;
        read_deadline_ms = expired ? NO_DEADLINE : steady_ms() + remaining_ms;
        switch (pipe.wait_readable(remaining_ms)) {
            case WaitResult::Readable: return IdleWait::Readable;
            case WaitResult::Closed: return IdleWait::Exit;
            case WaitResult::Elapsed: break;
        }
    }
}

void serve(const NativeMessagePipe& pipe, RequestHandler& requests, UpscaleCore& core, long idle_timeout_s) {
    const uint64_t idle_budget_ms = static_cast<uint64_t>(idle_timeout_s) * 1000;
    std::string payload;
    for (;;) {
        uint64_t read_deadline_ms = NO_DEADLINE;
        if (idle_budget_ms > 0
            && wait_for_request(pipe, core, idle_budget_ms, read_deadline_ms) == IdleWait::Exit) return;
        switch (pipe.read(payload, read_deadline_ms)) {
            case ReadResult::Message:
                core.note_activity();
                pipe.write(requests.handle(payload));
                break;
            case ReadResult::Oversize:
                pipe.write(error_response(anime4k::protocol::native_errors::kMessageTooLarge,
                                          "framed message exceeds 100 MiB"));
                break;
            case ReadResult::TimedOut:
                fprintf(stderr, "[host] framed read timed out within the idle budget: exiting, browser re-spawns on next frame\n");
                return;
            case ReadResult::Closed:
                return;
        }
    }
}

}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    const auto [options, exit_code] = parse_host_options(argc, argv, [](const char* name) { return std::getenv(name); });
    if (exit_code) return *exit_code;

    fprintf(stderr, "[host] AniWebScale ncnn-Vulkan host starting\n");
    if (!has_required_models(options.core)) return 1;
    apply_cpu_affinity_and_nice();

    UpscaleCore core;
    if (!core.init_device()) return 1;
    fprintf(stderr, "[host] heap budget=%u MB idle_timeout=%lds\n",
            core.heap_budget_start_mb(), options.idle_timeout_s);
    log_gpu_governor_levels();
    const std::string cache_dir = pipeline_cache_dir();
    const std::string cache_path = cache_dir + "/ncnn_pipeline_cache.bin";
    core.load_pipeline_cache(cache_path, cache_dir);
    if (!core.load_models(options.core)) return 1;

    if (options.warmup && !options.traffic_test) core.warmup();
    else fprintf(stderr, "[host] session warmup skipped\n");

#if NCNN_VULKAN
    if (options.traffic_test) {
        const int result = run_traffic_test(core.device(), core.blob_allocator(),
                                            core.staging_allocator(), *options.traffic_test);
        core.shutdown();
        return result;
    }
#endif

    core.note_activity();
    CoreUpscaleHandler upscaler(core);
    HttpTransport transport(upscaler);
    start_transport(transport);
    RequestHandler requests(upscaler, transport);
    serve(NativeMessagePipe(STDIN_FILENO, STDOUT_FILENO), requests, core, options.idle_timeout_s);

    transport.stop();
    core.save_pipeline_cache(cache_path);
    core.shutdown();
    fprintf(stderr, "[host] shutting down\n");
    return 0;
}

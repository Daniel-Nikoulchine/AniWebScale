#include <unistd.h>

#include <cstdio>
#include <map>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "anime4k/json.hpp"
#include "frame-payload.h"
#include "host-options.h"
#include "native-messaging.h"
#include "request-handler.h"

namespace {

using namespace aniwebscale;
using anime4k::json::Object;

void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

class Pipe {
public:
    Pipe() { require(::pipe(fds_) == 0, "pipe failed"); }
    ~Pipe() {
        ::close(fds_[0]);
        close_writer();
    }
    Pipe(const Pipe&) = delete;
    Pipe& operator=(const Pipe&) = delete;

    int reader() const { return fds_[0]; }
    int writer() const { return fds_[1]; }
    void close_writer() {
        if (fds_[1] >= 0) ::close(fds_[1]);
        fds_[1] = -1;
    }
    void send(const std::string& bytes) const {
        require(::write(fds_[1], bytes.data(), bytes.size()) == static_cast<ssize_t>(bytes.size()), "write failed");
    }

private:
    int fds_[2]{-1, -1};
};

class FakeUpscaler final : public UpscaleHandler {
public:
    int handle_frame(const unsigned char* rgba_in, int width, int height, int target_w, int target_h,
                     std::vector<unsigned char>& out, int& out_w, int& out_h,
                     std::string& err, std::string& err_stage,
                     const std::string& engine, FrameUpdate&) override {
        calls += 1;
        last_target_w = target_w;
        last_target_h = target_h;
        last_engine = engine;
        if (fail) {
            err = "device lost";
            err_stage = "inference";
            return 1;
        }
        out.assign(rgba_in, rgba_in + static_cast<size_t>(width) * height * 4);
        out_w = width;
        out_h = height;
        return 0;
    }

    int calls = 0;
    int last_target_w = -1;
    int last_target_h = -1;
    std::string last_engine;
    bool fail = false;
};

struct Session {
    FakeUpscaler upscaler;
    HttpTransport transport{upscaler};
    RequestHandler requests{upscaler, transport};

    Object ask(const std::string& payload) {
        const auto parsed = anime4k::json::parse(requests.handle(payload));
        require(parsed.value && parsed.value->is_object(), "response is not a JSON object");
        return *parsed.value->as_object();
    }
};

std::string text(const Object& object, const char* key) {
    const auto* value = anime4k::json::find(object, key);
    const auto* result = value != nullptr ? value->as_string() : nullptr;
    return result != nullptr ? *result : "";
}

void require_error(const Object& response, const std::string& code, bool recoverable) {
    require(text(response, "type") == "error", "expected an error response");
    require(text(response, "code") == code, ("expected error code " + code).c_str());
    require(anime4k::json::find(response, "recoverable")->as_bool() == recoverable, "wrong recoverable flag");
}

std::string upscale_request(const std::string& fields) {
    return R"({"type":"realesrganUpscale","requestId":"u",)" + fields + "}";
}

HostOptionsResult parse(std::vector<const char*> arguments, const std::map<std::string, std::string>& environment = {}) {
    arguments.insert(arguments.begin(), "host");
    return parse_host_options(static_cast<int>(arguments.size()), arguments.data(), [&](const char* name) {
        const auto entry = environment.find(name);
        return entry != environment.end() ? entry->second.c_str() : nullptr;
    });
}

void messages_round_trip() {
    Pipe pipe;
    const NativeMessagePipe messages(pipe.reader(), pipe.writer());
    std::string payload = "stale";
    require(messages.write("{\"a\":1}") && messages.write(""), "write failed");
    require(messages.read(payload, NO_DEADLINE) == ReadResult::Message && payload == "{\"a\":1}", "wrong message");
    require(messages.read(payload, NO_DEADLINE) == ReadResult::Message && payload.empty(), "wrong empty message");
}

void reports_pending_input_before_hangup() {
    Pipe pipe;
    const NativeMessagePipe messages(pipe.reader(), pipe.writer());
    require(messages.write("last"), "write failed");
    pipe.close_writer();
    std::string payload;
    require(messages.wait_readable(1000) == WaitResult::Readable, "pending input was dropped on hangup");
    require(messages.read(payload, NO_DEADLINE) == ReadResult::Message && payload == "last", "wrong last message");
    require(messages.wait_readable(1000) == WaitResult::Closed, "hangup was not reported");
    require(messages.read(payload, NO_DEADLINE) == ReadResult::Closed, "read after hangup did not close");
}

void truncated_message_respects_deadline_and_close() {
    Pipe pipe;
    const NativeMessagePipe messages(pipe.reader(), pipe.writer());
    std::string payload;
    pipe.send(std::string("\x10\0\0\0abc", 7));
    require(messages.read(payload, steady_ms() + 50) == ReadResult::TimedOut, "truncated message did not time out");
    pipe.send(std::string("\x10\0\0\0abc", 7));
    pipe.close_writer();
    require(messages.read(payload, NO_DEADLINE) == ReadResult::Closed, "truncated message did not close");
}

void oversize_message_is_skipped() {
    Pipe pipe;
    const NativeMessagePipe messages(pipe.reader(), pipe.writer());
    std::thread sender([&] {
        const uint32_t size = MAX_MESSAGE_BYTES + 1;
        pipe.send(std::string(reinterpret_cast<const char*>(&size), sizeof(size)));
        const std::string chunk(65536, 'x');
        for (uint32_t left = size; left > 0;) {
            const uint32_t count = left < chunk.size() ? left : static_cast<uint32_t>(chunk.size());
            pipe.send(chunk.substr(0, count));
            left -= count;
        }
        messages.write("next");
    });
    std::string payload;
    const ReadResult oversize = messages.read(payload, NO_DEADLINE);
    const ReadResult next = messages.read(payload, NO_DEADLINE);
    sender.join();
    require(oversize == ReadResult::Oversize, "oversize message was not reported");
    require(next == ReadResult::Message && payload == "next", "message after an oversize one was lost");
}

void base64_handles_padding_and_rejects_garbage() {
    std::vector<unsigned char> decoded;
    for (const std::string& plain : {std::string(), std::string("f"), std::string("fo"), std::string("foo"), std::string("\0\xff", 2)}) {
        const auto encoded = base64_encode(reinterpret_cast<const unsigned char*>(plain.data()), plain.size());
        require(base64_decode(encoded, decoded) && std::string(decoded.begin(), decoded.end()) == plain, "round trip failed");
    }
    require(base64_decode("Zm\n9v ", decoded) && decoded.size() == 3, "whitespace was not ignored");
    for (const char* invalid : {"Zg", "Zg=v", "=m9v", "Zg==Zg==", "Zm9*", "Zm9v\xff"}) {
        require(!base64_decode(invalid, decoded), "invalid base64 was accepted");
    }
}

void handshake_and_capabilities() {
    Session session;
    const auto ready = session.ask(R"({"type":"hello","requestId":"h","pageOrigin":"https://a.example"})");
    require(text(ready, "type") == "ready" && text(ready, "requestId") == "h", "wrong hello response");
    const auto capabilities = session.ask(R"({"type":"capabilities","requestId":"c"})");
    require(anime4k::json::find(capabilities, "realesrganHttp")->as_bool() == false,
            "a stopped transport must not be advertised");
    require_error(session.ask(R"({"type":"capabilities","pageOrigin":"x"})"), "invalid_request", false);
}

void rejects_malformed_requests() {
    Session session;
    require_error(session.ask("{nope"), "invalid_json", false);
    require(text(session.ask("[]"), "message") == "message must be a JSON object", "missing reason for non-object");
    require_error(session.ask(R"({"type":"nope"})"), "unknown_type", false);
    require_error(session.ask(upscale_request(R"("width":1,"height":1,"data":"AAAAAA==","bogus":1)")), "invalid_request", false);
    for (const char* width : {"0", "-1", "4097", "1e300", "-1e300", "\"1\"", "0.5"}) {
        require_error(session.ask(upscale_request(std::string(R"("height":1,"data":"AAAAAA==","width":)") + width)),
                      "invalid_request", false);
    }
    require_error(session.ask(upscale_request(R"("width":1,"height":1)")), "invalid_request", false);
    require_error(session.ask(upscale_request(R"("width":2,"height":1,"data":"AAAAAA==")")), "invalid_data", false);
    require_error(session.ask(upscale_request(R"("width":1,"height":1,"dmaBufIn":"x")")), "dma_buf_unsupported", false);
    require(session.upscaler.calls == 0, "a rejected request reached the upscaler");
}

void upscales_inline_pixels() {
    Session session;
    const auto response = session.ask(upscale_request(
        R"("width":1,"height":1,"data":"AQIDBA==","targetWidth":640,"targetHeight":1e300,"engine":"srvgg")"));
    require(text(response, "type") == "realesrganResult" && text(response, "data") == "AQIDBA==", "wrong result");
    require(session.upscaler.last_target_w == 640 && session.upscaler.last_target_h == 0, "wrong target size");
    require(session.upscaler.last_engine == "srvgg", "engine was not forwarded");

    session.upscaler.fail = true;
    const auto failure = session.ask(upscale_request(R"("width":1,"height":1,"data":"AQIDBA==")"));
    require_error(failure, "inference_failed", true);
    require(text(failure, "message") == "device lost" && text(failure, "stage") == "inference", "failure details were lost");
}

void upscales_shared_memory_pixels() {
    const std::string base = "/dev/shm/aniwebscale-protocol-test-" + std::to_string(::getpid());
    const std::string input = base + "-in", output = base + "-out";
    require(!write_shm_rgba(input, {1, 2, 3, 4}), "could not prepare shared memory");
    Session session;
    const auto response = session.ask(upscale_request(
        R"("width":1,"height":1,"shmIn":")" + input + R"(","shmOut":")" + output + "\""));
    std::vector<unsigned char> pixels;
    const auto read_error = read_shm_rgba(output, 4, pixels);
    const auto short_input = session.ask(upscale_request(R"("width":2,"height":1,"shmIn":")" + input + "\""));
    ::unlink(input.c_str());
    ::unlink(output.c_str());
    require(text(response, "shmOut") == output && text(response, "data").empty(), "wrong shared memory result");
    require(!read_error && pixels == std::vector<unsigned char>({1, 2, 3, 4}), "wrong shared memory pixels");
    require_error(short_input, "shm_read_failed", true);
    for (const char* path : {"/tmp/x", "/dev/shm/../x", "/dev/shm/a/./b"}) {
        require_error(session.ask(upscale_request(std::string(R"("width":1,"height":1,"shmIn":")") + path + "\"")),
                      "shm_path_rejected", false);
    }
    require_error(session.ask(upscale_request(R"("width":1,"height":1,"shmIn":")" + input + "\"")), "shm_open_failed", true);
}

void options_have_documented_defaults() {
    const auto [options, exit_code] = parse({});
    require(!exit_code && options.idle_timeout_s == 90 && options.warmup && !options.traffic_test, "wrong host defaults");
    require(options.core.use_fp16 && !options.core.use_int8 && options.core.infer_div == 1, "wrong precision defaults");
    require(options.core.fp32_budget_ms == 44.0 && options.core.fp32_min_scale == 0.5, "wrong governor defaults");
    require(!options.core.param_path.empty() && !options.core.bin_path.empty(), "missing model paths");
}

void arguments_override_environment() {
    const std::map<std::string, std::string> environment{
        {"ANIWEBSCALE_NO_FP16", "1"}, {"ANIWEBSCALE_HOST_IDLE_TIMEOUT_S", "5"}, {"ANIWEBSCALE_NO_WARMUP", "1"},
        {"ANIWEBSCALE_INFER_DIV", "2"}, {"ANIWEBSCALE_FP32_BUDGET_MS", "12.5"}, {"ANIWEBSCALE_SRVGG_ENGINE", "srvgg"}};
    const auto from_environment = parse({}, environment).options;
    require(!from_environment.core.use_fp16 && from_environment.idle_timeout_s == 5 && !from_environment.warmup, "environment ignored");
    require(from_environment.core.infer_div == 2 && from_environment.core.fp32_budget_ms == 12.5
            && from_environment.core.use_srvgg_engine, "core environment ignored");

    const auto overridden = parse({"--fp16", "--idle-timeout", "0", "--param", "a", "--bin", "b"}, environment).options;
    require(overridden.core.use_fp16 && overridden.idle_timeout_s == 0, "arguments did not win");
    require(overridden.core.param_path == "a" && overridden.core.bin_path == "b", "model arguments did not win");
}

void invalid_arguments_stop_the_host() {
    require(parse({"--help"}).exit_code == 0, "help must succeed");
    require(parse({"--idle-timeout", "4x"}).exit_code == 1, "invalid timeout accepted");
    require(parse({"--idle-timeout", ""}).exit_code == 1, "empty timeout accepted");
    require(parse({"--idle-timeout", "-1"}).exit_code == 1, "negative timeout accepted");
    require(parse({"--traffic-test", "0", "5"}).exit_code == 1, "invalid traffic test accepted");
    require(parse({}, {{"ANIWEBSCALE_HOST_IDLE_TIMEOUT_S", "soon"}}).options.idle_timeout_s == 90, "invalid environment timeout used");
    const auto traffic = parse({"--traffic-test", "64", "32", "--no-fp16"}).options;
    require(traffic.traffic_test && traffic.traffic_test->height == 32 && traffic.traffic_test->iterations == 10
            && !traffic.core.use_fp16, "wrong traffic test options");
}

}

int main() {
    const std::pair<const char*, void (*)()> tests[] = {
        {"messages round trip", messages_round_trip},
        {"pending input is reported before hangup", reports_pending_input_before_hangup},
        {"truncated messages respect deadline and close", truncated_message_respects_deadline_and_close},
        {"oversize messages are skipped", oversize_message_is_skipped},
        {"base64 padding and garbage", base64_handles_padding_and_rejects_garbage},
        {"handshake and capabilities", handshake_and_capabilities},
        {"malformed requests are rejected", rejects_malformed_requests},
        {"inline pixels are upscaled", upscales_inline_pixels},
        {"shared memory pixels are upscaled", upscales_shared_memory_pixels},
        {"documented option defaults", options_have_documented_defaults},
        {"arguments override environment", arguments_override_environment},
        {"invalid arguments stop the host", invalid_arguments_stop_the_host},
    };
    int failures = 0;
    for (const auto& [name, test] : tests) {
        try {
            test();
            printf("PASS %s\n", name);
        } catch (const std::exception& error) {
            printf("FAIL %s: %s\n", name, error.what());
            failures += 1;
        }
    }
    return failures == 0 ? 0 : 1;
}

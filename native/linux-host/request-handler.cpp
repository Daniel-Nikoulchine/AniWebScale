#include "request-handler.h"

#include <chrono>
#include <climits>
#include <cstdio>
#include <initializer_list>
#include <string_view>

#include "anime4k/native_error_codes.hpp"
#include "anime4k/protocol_version.hpp"
#include "frame-payload.h"

namespace aniwebscale {

using anime4k::json::Array;
using anime4k::json::Object;
using anime4k::json::Value;

namespace native_errors = anime4k::protocol::native_errors;

namespace {

std::string string_field(const Object& object, std::string_view key) {
    const Value* value = anime4k::json::find(object, key);
    const std::string* text = value != nullptr ? value->as_string() : nullptr;
    return text != nullptr ? *text : std::string();
}

int dimension_field(const Object& object, std::string_view key) {
    const Value* value = anime4k::json::find(object, key);
    const double number = value != nullptr ? value->as_number().value_or(0) : 0;
    return number >= 1 && number <= INT_MAX ? static_cast<int>(number) : 0;
}

bool is_recoverable(std::string_view code) {
    return code == native_errors::kInferenceFailed
        || code == native_errors::kShmOpenFailed
        || code == native_errors::kShmReadFailed
        || code == native_errors::kShmWriteFailed
        || code == native_errors::kShmWriteIncomplete;
}

Object envelope(const char* type) {
    Object message;
    message["type"] = Value(type);
    message["protocolVersion"] = Value(static_cast<double>(anime4k::protocol::kProtocolVersion));
    return message;
}

Object reply(const char* type, const std::string& request_id) {
    Object message = envelope(type);
    message["requestId"] = Value(request_id);
    return message;
}

void describe_error(Object& message, const char* code, const std::string& text) {
    message["code"] = Value(code);
    message["message"] = Value(text);
    message["recoverable"] = Value(is_recoverable(code));
}

std::string serialize(Object message) {
    return anime4k::json::stringify(Value(std::move(message)));
}

std::string rejection(const std::string& request_id, const char* code,
                      const std::string& text, const std::string& stage = "") {
    Object message = reply("error", request_id);
    describe_error(message, code, text);
    if (!stage.empty()) message["stage"] = Value(stage);
    return serialize(std::move(message));
}

const std::string* unexpected_property(const Object& object,
                                       std::initializer_list<std::string_view> allowed) {
    for (const auto& entry : object) {
        bool known = false;
        for (const std::string_view candidate : allowed) known = known || entry.first == candidate;
        if (!known) return &entry.first;
    }
    return nullptr;
}

std::string unexpected_property_rejection(const std::string& request_id, const std::string& property) {
    return rejection(request_id, native_errors::kInvalidRequest, "unexpected property: " + property);
}

}

std::string error_response(const char* code, const std::string& message) {
    Object error = envelope("error");
    describe_error(error, code, message);
    return serialize(std::move(error));
}

std::string RequestHandler::handle(const std::string& payload) {
    const auto parsed = anime4k::json::parse(payload);
    const Object* request = parsed.value ? parsed.value->as_object() : nullptr;
    if (request == nullptr) {
        const std::string reason = parsed.value ? "message must be a JSON object" : parsed.error;
        fprintf(stderr, "[host] invalid json: %s\n", reason.c_str());
        return error_response(native_errors::kInvalidJson, reason);
    }
    const std::string type = string_field(*request, "type");
    const std::string request_id = string_field(*request, "requestId");
    if (type == "hello") return hello(*request, request_id);
    if (type == "capabilities") {
        const auto* property = unexpected_property(*request, {"type", "protocolVersion", "requestId"});
        return property != nullptr ? unexpected_property_rejection(request_id, *property)
                                   : capabilities(request_id);
    }
    if (type == "realesrganUpscale" || type == "upscale") return upscale(*request, request_id);
    return rejection(request_id, native_errors::kUnknownType, "unknown request type: " + type);
}

std::string RequestHandler::hello(const Object& request, const std::string& request_id) {
    if (const auto* property = unexpected_property(
            request, {"type", "protocolVersion", "requestId", "pageOrigin"})) {
        return unexpected_property_rejection(request_id, *property);
    }
    transport_.allow_page_origin(string_field(request, "pageOrigin"));
    Object response = reply("ready", request_id);
    response["httpPort"] = Value(transport_.port());
    response["httpToken"] = Value(transport_.token());
    return serialize(std::move(response));
}

std::string RequestHandler::capabilities(const std::string& request_id) const {
    Object response = reply("capabilities", request_id);
    response["windowsCapture"] = Value(false);
    response["d3d11"] = Value(false);
    response["vulkanNcnn"] = Value(true);
    response["realesrganVulkan"] = Value(true);
    response["realesrganShm"] = Value(true);
    response["realesrganHttp"] = Value(transport_.port() > 0);
    response["httpPort"] = Value(transport_.port());
    response["httpToken"] = Value(transport_.token());
    response["realesrganDmaBuf"] = Value(false);
    response["modes"] = Value(Array{Value("REALESRGAN")});
    response["qualities"] = Value(Array{Value("M"), Value("VL"), Value("UL")});
    return serialize(std::move(response));
}

std::string RequestHandler::upscale(const Object& request, const std::string& request_id) {
    if (const auto* property = unexpected_property(
            request, {"type", "protocolVersion", "requestId",
                      "width", "height", "targetWidth", "targetHeight",
                      "data", "shmIn", "shmOut", "dmaBufIn", "engine", "fp16"})) {
        return unexpected_property_rejection(request_id, *property);
    }
    if (!string_field(request, "dmaBufIn").empty()) {
        return rejection(request_id, native_errors::kDmaBufUnsupported,
                         "DMA-BUF import not available: browser capture cannot export DMA-BUF fds "
                         "(no WebExtension API). Use shmIn/shmOut instead.");
    }
    const int width = dimension_field(request, "width");
    const int height = dimension_field(request, "height");
    const std::string data = string_field(request, "data");
    const std::string shm_in = string_field(request, "shmIn");
    const std::string shm_out = string_field(request, "shmOut");
    if (width <= 0 || height <= 0 || width > MAX_FRAME_DIM || height > MAX_FRAME_DIM
        || (data.empty() && shm_in.empty())) {
        return rejection(request_id, native_errors::kInvalidRequest, "missing width/height/data");
    }

    const size_t input_size = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
    std::vector<unsigned char> input;
    if (!shm_in.empty()) {
        if (const auto error = read_shm_rgba(shm_in, input_size, input)) {
            return rejection(request_id, error->code, error->message);
        }
    } else if (!base64_decode(data, input) || input.size() != input_size) {
        return rejection(request_id, native_errors::kInvalidData, "base64 decode failed or size mismatch");
    }

    std::vector<unsigned char> output;
    int output_width = 0, output_height = 0;
    std::string error, stage;
    FrameUpdate update;
    const auto started = std::chrono::steady_clock::now();
    if (upscaler_.handle_frame(input.data(), width, height,
                               dimension_field(request, "targetWidth"),
                               dimension_field(request, "targetHeight"),
                               output, output_width, output_height, error, stage,
                               string_field(request, "engine"), update) != 0) {
        return rejection(request_id, native_errors::kInferenceFailed,
                         error.empty() ? "unknown" : error, stage);
    }
    const double elapsed_ms = std::chrono::duration<double, std::milli>(
        std::chrono::steady_clock::now() - started).count();
    fprintf(stderr, "[host] upscale %dx%d -> %dx%d %.1f ms\n",
            width, height, output_width, output_height, elapsed_ms);

    Object response = reply("realesrganResult", request_id);
    response["width"] = Value(output_width);
    response["height"] = Value(output_height);
    response["timeMs"] = Value(elapsed_ms);
    if (shm_out.empty()) {
        response["data"] = Value(base64_encode(output.data(), output.size()));
    } else {
        if (const auto write_error = write_shm_rgba(shm_out, output)) {
            return rejection(request_id, write_error->code, write_error->message);
        }
        response["shmOut"] = Value(shm_out);
    }
    return serialize(std::move(response));
}

}

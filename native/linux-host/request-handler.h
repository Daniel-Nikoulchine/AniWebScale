#pragma once

#include <string>

#include "anime4k/json.hpp"
#include "http-transport.h"

namespace aniwebscale {

std::string error_response(const char* code, const std::string& message);

class RequestHandler {
public:
    RequestHandler(UpscaleHandler& upscaler, HttpTransport& transport)
        : upscaler_(upscaler), transport_(transport) {}

    std::string handle(const std::string& payload);

private:
    std::string hello(const anime4k::json::Object& request, const std::string& request_id);
    std::string capabilities(const std::string& request_id) const;
    std::string upscale(const anime4k::json::Object& request, const std::string& request_id);

    UpscaleHandler& upscaler_;
    HttpTransport& transport_;
};

}

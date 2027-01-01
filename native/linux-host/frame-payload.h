#pragma once

#include <cstddef>
#include <optional>
#include <string>
#include <vector>

namespace aniwebscale {

struct PayloadError {
    const char* code;
    std::string message;
};

std::string base64_encode(const unsigned char* data, size_t len);
bool base64_decode(const std::string& in, std::vector<unsigned char>& out);

std::optional<PayloadError> read_shm_rgba(const std::string& path, size_t size,
                                          std::vector<unsigned char>& rgba);
std::optional<PayloadError> write_shm_rgba(const std::string& path,
                                           const std::vector<unsigned char>& rgba);

}

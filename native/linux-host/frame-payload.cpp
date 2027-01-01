#include "frame-payload.h"

#include <fcntl.h>
#include <unistd.h>

#include <cerrno>
#include <cstdint>
#include <cstring>

#include "anime4k/native_error_codes.hpp"

namespace aniwebscale {

namespace native_errors = anime4k::protocol::native_errors;

namespace {

const char* b64_chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const int8_t b64_dec_table[256] = {
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
    52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
    -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
    15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
    -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
    41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
};

bool is_safe_shm_path(const std::string& path) {
    if (path.compare(0, 9, "/dev/shm/") != 0) return false;
    if (path.size() >= 1024) return false;
    size_t start = 9;
    while (start <= path.size()) {
        const size_t slash = path.find('/', start);
        const size_t end = slash == std::string::npos ? path.size() : slash;
        const std::string segment = path.substr(start, end - start);
        if (segment == "." || segment == "..") return false;
        if (slash == std::string::npos) break;
        start = slash + 1;
    }
    return true;
}

}

std::string base64_encode(const unsigned char* data, size_t len) {
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    size_t i = 0;
    for (; i + 2 < len; i += 3) {
        uint32_t triple = (uint32_t(data[i]) << 16) | (uint32_t(data[i+1]) << 8) | uint32_t(data[i+2]);
        out.push_back(b64_chars[(triple >> 18) & 63]);
        out.push_back(b64_chars[(triple >> 12) & 63]);
        out.push_back(b64_chars[(triple >> 6) & 63]);
        out.push_back(b64_chars[triple & 63]);
    }
    size_t rem = len - i;
    if (rem == 1) {
        uint32_t triple = uint32_t(data[i]) << 16;
        out.push_back(b64_chars[(triple >> 18) & 63]);
        out.push_back(b64_chars[(triple >> 12) & 63]);
        out.push_back('=');
        out.push_back('=');
    } else if (rem == 2) {
        uint32_t triple = (uint32_t(data[i]) << 16) | (uint32_t(data[i+1]) << 8);
        out.push_back(b64_chars[(triple >> 18) & 63]);
        out.push_back(b64_chars[(triple >> 12) & 63]);
        out.push_back(b64_chars[(triple >> 6) & 63]);
        out.push_back('=');
    }
    return out;
}

bool base64_decode(const std::string& in, std::vector<unsigned char>& out) {
    out.clear();
    out.reserve(in.size() * 3 / 4);
    const size_t len = in.size();
    size_t i = 0;
    auto is_ws = [](char c) {
        return c == '\n' || c == '\r' || c == ' ' || c == '\t';
    };
    for (;;) {
        char q[4];
        int qn = 0;
        while (qn < 4 && i < len) {
            const char c = in[i++];
            if (is_ws(c)) continue;
            q[qn++] = c;
        }
        if (qn == 0) return true;
        if (qn < 4) return false;
        int8_t d[4];
        for (int k = 0; k < 4; k++) {
            if (q[k] == '=') {
                d[k] = -2;
            } else {
                d[k] = b64_dec_table[(unsigned char)q[k]];
                if (d[k] < 0) return false;
            }
        }
        if (d[0] == -2 || d[1] == -2) return false;
        if (d[2] == -2) {
            if (d[3] != -2) return false;
            const uint32_t triple = (uint32_t(d[0]) << 18) | (uint32_t(d[1]) << 12);
            out.push_back((triple >> 16) & 0xFF);
            while (i < len) {
                if (!is_ws(in[i++])) return false;
            }
            return true;
        }
        if (d[3] == -2) {
            const uint32_t triple = (uint32_t(d[0]) << 18) | (uint32_t(d[1]) << 12) | (uint32_t(d[2]) << 6);
            out.push_back((triple >> 16) & 0xFF);
            out.push_back((triple >> 8) & 0xFF);
            while (i < len) {
                if (!is_ws(in[i++])) return false;
            }
            return true;
        }
        const uint32_t triple = (uint32_t(d[0]) << 18) | (uint32_t(d[1]) << 12)
            | (uint32_t(d[2]) << 6) | uint32_t(d[3]);
        out.push_back((triple >> 16) & 0xFF);
        out.push_back((triple >> 8) & 0xFF);
        out.push_back(triple & 0xFF);
    }
}

std::optional<PayloadError> read_shm_rgba(const std::string& path, size_t size,
                                          std::vector<unsigned char>& rgba) {
    if (!is_safe_shm_path(path)) {
        return PayloadError{native_errors::kShmPathRejected, "shmIn must live under /dev/shm/"};
    }
    const int fd = ::open(path.c_str(), O_RDONLY | O_NOFOLLOW);
    if (fd < 0) {
        return PayloadError{native_errors::kShmOpenFailed,
                            std::string("failed to open shmIn: ") + strerror(errno)};
    }
    rgba.resize(size);
    size_t received = 0;
    while (received < size) {
        const ssize_t count = ::read(fd, rgba.data() + received, size - received);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        received += static_cast<size_t>(count);
    }
    ::close(fd);
    if (received != size) return PayloadError{native_errors::kShmReadFailed, "shmIn size mismatch"};
    return std::nullopt;
}

std::optional<PayloadError> write_shm_rgba(const std::string& path,
                                           const std::vector<unsigned char>& rgba) {
    if (!is_safe_shm_path(path)) {
        return PayloadError{native_errors::kShmPathRejected, "shmOut must live under /dev/shm/"};
    }
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600);
    if (fd < 0) {
        return PayloadError{native_errors::kShmWriteFailed,
                            std::string("failed to open shmOut: ") + strerror(errno)};
    }
    size_t sent = 0;
    while (sent < rgba.size()) {
        const ssize_t count = ::write(fd, rgba.data() + sent, rgba.size() - sent);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        sent += static_cast<size_t>(count);
    }
    ::close(fd);
    if (sent != rgba.size()) {
        return PayloadError{native_errors::kShmWriteIncomplete, "shmOut write incomplete"};
    }
    return std::nullopt;
}

}

#include "native-messaging.h"

#include <poll.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstring>

namespace aniwebscale {

namespace {

constexpr uint64_t MAX_POLL_MS = 60'000;

uint32_t little_endian(uint32_t value) {
#if __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
    return __builtin_bswap32(value);
#else
    return value;
#endif
}

}

uint64_t steady_ms() {
    return static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count());
}

WaitResult NativeMessagePipe::wait_readable(uint64_t wait_ms) const {
    pollfd descriptor{input_fd_, POLLIN, 0};
    const int ready = ::poll(&descriptor, 1, static_cast<int>(std::min(wait_ms, MAX_POLL_MS)));
    if (ready == 0) return WaitResult::Elapsed;
    if (ready < 0) {
        if (errno == EINTR) return WaitResult::Elapsed;
        fprintf(stderr, "[host] poll failed: %s\n", strerror(errno));
        return WaitResult::Closed;
    }
    return (descriptor.revents & POLLIN) != 0 ? WaitResult::Readable : WaitResult::Closed;
}

ReadResult NativeMessagePipe::read_exact(void* buffer, size_t size, uint64_t deadline_ms) const {
    auto* bytes = static_cast<char*>(buffer);
    size_t received = 0;
    while (received < size) {
        const uint64_t now = steady_ms();
        if (now >= deadline_ms) return ReadResult::TimedOut;
        const WaitResult waited = wait_readable(deadline_ms - now);
        if (waited == WaitResult::Elapsed) continue;
        if (waited == WaitResult::Closed) return ReadResult::Closed;
        const ssize_t count = ::read(input_fd_, bytes + received, size - received);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return ReadResult::Closed;
        received += static_cast<size_t>(count);
    }
    return ReadResult::Message;
}

ReadResult NativeMessagePipe::discard(uint32_t size, uint64_t deadline_ms) const {
    char sink[65536];
    while (size > 0) {
        const uint32_t count = std::min<uint32_t>(size, sizeof(sink));
        const ReadResult result = read_exact(sink, count, deadline_ms);
        if (result != ReadResult::Message) return result;
        size -= count;
    }
    return ReadResult::Oversize;
}

ReadResult NativeMessagePipe::read(std::string& payload, uint64_t deadline_ms) const {
    uint32_t size = 0;
    const ReadResult header = read_exact(&size, sizeof(size), deadline_ms);
    if (header != ReadResult::Message) return header;
    size = little_endian(size);
    if (size > MAX_MESSAGE_BYTES) {
        fprintf(stderr, "[host] framed message too large: %u, discarding\n", size);
        return discard(size, deadline_ms);
    }
    payload.resize(size);
    return read_exact(payload.data(), size, deadline_ms);
}

bool NativeMessagePipe::write_exact(const void* buffer, size_t size) const {
    const auto* bytes = static_cast<const char*>(buffer);
    size_t sent = 0;
    while (sent < size) {
        const ssize_t count = ::write(output_fd_, bytes + sent, size - sent);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        sent += static_cast<size_t>(count);
    }
    return true;
}

bool NativeMessagePipe::write(const std::string& payload) const {
    const uint32_t size = little_endian(static_cast<uint32_t>(payload.size()));
    return write_exact(&size, sizeof(size)) && write_exact(payload.data(), payload.size());
}

}

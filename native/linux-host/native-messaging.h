#pragma once

#include <cstdint>
#include <string>

namespace aniwebscale {

inline constexpr uint32_t MAX_MESSAGE_BYTES = 100 * 1024 * 1024;
inline constexpr uint64_t NO_DEADLINE = UINT64_MAX;

uint64_t steady_ms();

enum class ReadResult { Message, Oversize, TimedOut, Closed };
enum class WaitResult { Readable, Elapsed, Closed };

class NativeMessagePipe {
public:
    NativeMessagePipe(int input_fd, int output_fd) : input_fd_(input_fd), output_fd_(output_fd) {}

    WaitResult wait_readable(uint64_t wait_ms) const;
    ReadResult read(std::string& payload, uint64_t deadline_ms) const;
    bool write(const std::string& payload) const;

private:
    ReadResult read_exact(void* buffer, size_t size, uint64_t deadline_ms) const;
    ReadResult discard(uint32_t size, uint64_t deadline_ms) const;
    bool write_exact(const void* buffer, size_t size) const;

    int input_fd_;
    int output_fd_;
};

}

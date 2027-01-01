
#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include <unordered_set>

#include "frame-plan.h"

namespace aniwebscale {

class UpscaleHandler {
public:
    virtual ~UpscaleHandler() = default;
    virtual int handle_frame(const unsigned char* rgba_in, int width, int height,
                             int target_w, int target_h,
                             std::vector<unsigned char>& out, int& out_w, int& out_h,
                             std::string& err, std::string& err_stage,
                             const std::string& engine, FrameUpdate& update) = 0;
};

inline constexpr long long MAX_BODY = 64 * 1024 * 1024;
inline constexpr int MAX_FRAME_DIM = 4096;
inline constexpr uint64_t REQUEST_BUDGET_MS = 30'000;

void parse_query(const std::string& query, std::string& token, int& w, int& h,
                 int& tw, int& th, std::string& engine);

void write_response(int fd, int status, const std::string& text,
                    const unsigned char* body, long long body_len,
                    int out_w, int out_h, bool keep_alive,
                    const std::string& allow_origin = "", const FrameUpdate& update = {});

class HttpTransport {
public:
    explicit HttpTransport(UpscaleHandler& handler) : handler_(handler) {}
    HttpTransport(const HttpTransport&) = delete;
    HttpTransport& operator=(const HttpTransport&) = delete;
    ~HttpTransport();

    bool start(std::string& err);

    int port() const { return port_; }
    const std::string& token() const { return token_; }

    void allow_page_origin(const std::string& origin);
    void stop();

private:
    struct Connection {
        explicit Connection(int socket) : fd(socket) {}
        std::mutex mutex;
        int fd;
        std::thread thread;
        std::atomic<bool> finished{false};
    };

    void accept_loop();
    void handle_conn(int fd);
    bool allows_origin(const std::string& origin);

    std::mutex origins_mutex_;
    std::unordered_set<std::string> page_origins_;

    UpscaleHandler& handler_;
    int listen_fd_ = -1;
    int port_ = 0;
    std::string token_;
    std::thread thread_;
    std::atomic<bool> stop_{false};
    std::vector<std::unique_ptr<Connection>> connections_;
};

}

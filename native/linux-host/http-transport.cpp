
#include "http-transport.h"

#include <algorithm>
#include <chrono>
#include <charconv>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <random>
#include <system_error>

#include <netinet/in.h>
#include <arpa/inet.h>
#include <poll.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <unistd.h>
#include <errno.h>

namespace aniwebscale {
namespace {

struct ConnBuf {
    int fd;
    const std::atomic<bool>* stop;
    std::vector<char> buf;
    size_t pos = 0;
    size_t len = 0;
    uint64_t deadline_ms = UINT64_MAX;

    explicit ConnBuf(int f, const std::atomic<bool>* stop_flag) : fd(f), stop(stop_flag), buf(64 * 1024) {}

    static uint64_t steady_ms() {
        return (uint64_t)std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
    }

    ssize_t receive(void* dest, size_t capacity) {
        for (;;) {
            if (stop->load(std::memory_order_relaxed)) return 0;
            const uint64_t now = steady_ms();
            if (now >= deadline_ms) return 0;
            const uint64_t remain = deadline_ms - now;
            pollfd pfd{};
            pfd.fd = fd;
            pfd.events = POLLIN;
            const int pr = ::poll(&pfd, 1, remain > 100 ? 100 : (int)remain);
            if (pr < 0) {
                if (errno == EINTR) continue;
                return 0;
            }
            if (pr == 0) continue;
            if (!(pfd.revents & POLLIN)) return 0;
            const ssize_t r = ::recv(fd, dest, capacity, 0);
            if (r < 0 && errno == EINTR) continue;
            return r;
        }
    }

    bool fill() {
        if (pos > 0 && len > pos) {
            memmove(buf.data(), buf.data() + pos, len - pos);
            len -= pos;
            pos = 0;
        } else if (pos == len) {
            pos = 0;
            len = 0;
        }
        if (len == buf.size()) return false;
        const auto count = receive(buf.data() + len, buf.size() - len);
        if (count <= 0) return false;
        len += static_cast<size_t>(count);
        return true;
    }

    bool read_line(std::string& line) {
        line.clear();
        for (;;) {
            for (size_t i = pos; i < len; ++i) {
                if (buf[i] == '\n') {
                    size_t e = i;
                    if (e > pos && buf[e - 1] == '\r') --e;
                    line.assign(buf.data() + pos, e - pos);
                    pos = i + 1;
                    return true;
                }
            }
            if (!fill()) return false;
        }
    }

    bool read_exact(std::vector<unsigned char>& out, size_t n) {
        out.resize(alignedFrameBytes(n));
        size_t used = std::min(n, len - pos);
        std::memcpy(out.data(), buf.data() + pos, used);
        pos += used;
        while (used < n) {
            const auto count = receive(out.data() + used, n - used);
            if (count <= 0) return false;
            used += static_cast<size_t>(count);
        }
        return true;
    }
};

bool send_all(int fd, const char* data, size_t n) {
    size_t off = 0;
    while (off < n) {
        ssize_t w = ::send(fd, data + off, n - off, MSG_NOSIGNAL);
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            return false;
        }
        off += static_cast<size_t>(w);
    }
    return true;
}

bool send_two(int fd, const char* first, size_t first_len, const char* second, size_t second_len) {
    iovec vectors[2];
    vectors[0] = {const_cast<char*>(first), first_len};
    vectors[1] = {const_cast<char*>(second), second_len};
    int index = 0;
    size_t offset = 0;
    auto length = [&](int i) { return i == 0 ? first_len : second_len; };
    while (index < 2) {
        if (length(index) == 0) { ++index; offset = 0; continue; }
        iovec remaining[2];
        int count = 0;
        for (int i = index; i < 2; ++i) {
            if (length(i) == 0) continue;
            const char* base = i == 0 ? first : second;
            size_t len = length(i) - (i == index ? offset : 0);
            remaining[count++] = {const_cast<char*>(base + (i == index ? offset : 0)), len};
        }
        ssize_t w = ::writev(fd, remaining, count);
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            return false;
        }
        size_t written = static_cast<size_t>(w);
        while (index < 2) {
            const size_t available = length(index) - offset;
            if (written < available) {
                offset += written;
                break;
            }
            written -= available;
            ++index;
            offset = 0;
        }
    }
    return true;
}

bool constant_time_equals(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < a.size(); ++i) {
        diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
    }
    return diff == 0;
}

}

void parse_query(const std::string& query, std::string& token, int& w, int& h,
                 int& tw, int& th, std::string& engine) {
    size_t start = 0;
    while (start <= query.size()) {
        size_t amp = query.find('&', start);
        std::string pair = query.substr(start, amp == std::string::npos ? std::string::npos : amp - start);
        size_t eq = pair.find('=');
        if (eq != std::string::npos) {
            const std::string key = pair.substr(0, eq);
            const std::string value = pair.substr(eq + 1);
            if (key == "token") token = value;
            else if (key == "w") w = atoi(value.c_str());
            else if (key == "h") h = atoi(value.c_str());
            else if (key == "tw") tw = atoi(value.c_str());
            else if (key == "th") th = atoi(value.c_str());
            else if (key == "engine") engine = value;
        }
        if (amp == std::string::npos) break;
        start = amp + 1;
    }
}

bool is_extension_origin(const std::string& origin) {
    const bool chrome = origin.rfind("chrome-extension://", 0) == 0;
    const bool mozilla = origin.rfind("moz-extension://", 0) == 0;
    if (!chrome && !mozilla) return false;
    for (const char c : origin) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
            || c == '-' || c == '.' || c == ':' || c == '/';
        if (!ok) return false;
    }
    return true;
}

void write_response(int fd, int status, const std::string& text,
                    const unsigned char* body, long long body_len,
                    int out_w, int out_h, bool keep_alive,
                    const std::string& allow_origin, const FrameUpdate& update) {
    const bool has_text = !text.empty() && status != 200 && status != 204;
    const char* content_type = status == 200 ? "application/octet-stream" : "text/plain";
    std::string reason;
    if (status == 200) reason = "OK";
    else if (status == 204) reason = "No Content";
    else {
        for (const char c : text) {
            if (c == '\r' || c == '\n') break;
            reason.push_back((c >= 0x20 && c < 0x7f) ? c : ' ');
            if (reason.size() >= 96) break;
        }
    }
    char head[768];
    int n = snprintf(head, sizeof(head),
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %lld\r\n"
        "Access-Control-Allow-Headers: Content-Type, X-AniWebScale-Token, X-Frame-Width, X-Frame-Height, X-Frame-Base\r\n"
        "Access-Control-Allow-Methods: POST, OPTIONS\r\n"
        "Access-Control-Allow-Private-Network: true\r\n"
        "Access-Control-Expose-Headers: X-Frame-Width, X-Frame-Height, X-Frame-Id, X-Frame-Patch, X-Frame-Storage, Server-Timing\r\n"
        "Vary: Origin\r\n"
        "Access-Control-Max-Age: 86400\r\n"
        "X-Frame-Width: %d\r\n"
        "X-Frame-Height: %d\r\n"
        "Connection: %s\r\n"
        "\r\n",
        status, reason.c_str(), content_type,
        body != nullptr && body_len > 0 ? body_len : (has_text ? static_cast<long long>(text.size()) : 0),
        out_w, out_h,
        keep_alive ? "keep-alive" : "close");
    if (n <= 0 || n >= static_cast<int>(sizeof(head))) {
        const char* fallback = "HTTP/1.1 500 Internal Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        send_all(fd, fallback, strlen(fallback));
        return;
    }
    std::string head_text(head, static_cast<size_t>(n));
    if (status == 200) {
        head_text.insert(head_text.size() - 2, update.fp16_storage
            ? "X-Frame-Storage: fp16\r\n" : "X-Frame-Storage: fp32\r\n");
        std::string timing = "Server-Timing: queue;dur=" + std::to_string(update.queue_ms);
        if (update.gpu_ms > 0) timing += ", gpu;dur=" + std::to_string(update.gpu_ms);
        head_text.insert(head_text.size() - 2, timing + "\r\n");
    }
    if (update.id) {
        std::string headers = "X-Frame-Id: " + std::to_string(update.id) + "\r\n";
        if (update.width > 0) {
            headers += "X-Frame-Patch: " + std::to_string(update.base) + "," +
                std::to_string(update.x) + "," + std::to_string(update.y) + "," +
                std::to_string(update.width) + "," + std::to_string(update.height) + "\r\n";
        }
        head_text.insert(head_text.size() - 2, headers);
    }
    if (!allow_origin.empty()) {
        const std::string line = "Access-Control-Allow-Origin: " + allow_origin + "\r\n";
        const size_t terminator = head_text.rfind("\r\n\r\n");
        if (terminator != std::string::npos) head_text.insert(terminator + 2, line);
    }
    const char* payload = nullptr;
    size_t payload_len = 0;
    if (body != nullptr && body_len > 0) {
        payload = reinterpret_cast<const char*>(body);
        payload_len = static_cast<size_t>(body_len);
    } else if (has_text) {
        payload = text.data();
        payload_len = text.size();
    }
    send_two(fd, head_text.data(), head_text.size(), payload, payload_len);
}

void HttpTransport::allow_page_origin(const std::string& origin) {
    const size_t start = origin.starts_with("https://") ? 8 : origin.starts_with("http://") ? 7 : 0;
    if (!start || origin.size() <= start || origin.size() > 512 ||
        origin.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789.-_:[]", start) != std::string::npos) return;
    std::lock_guard lock(origins_mutex_);
    page_origins_.insert(origin);
}

bool HttpTransport::allows_origin(const std::string& origin) {
    if (is_extension_origin(origin)) return true;
    std::lock_guard lock(origins_mutex_);
    return page_origins_.contains(origin);
}

void HttpTransport::handle_conn(int fd) {
    ConnBuf conn(fd, &stop_);
    std::vector<unsigned char> body, out;
    for (;;) {
        conn.deadline_ms = ConnBuf::steady_ms() + REQUEST_BUDGET_MS;
        std::string request_line;
        if (!conn.read_line(request_line)) return;

        std::string method, target;
        {
            size_t sp1 = request_line.find(' ');
            size_t sp2 = sp1 == std::string::npos ? std::string::npos : request_line.find(' ', sp1 + 1);
            if (sp1 == std::string::npos || sp2 == std::string::npos) {
                write_response(fd, 400, "malformed request line", nullptr, 0, 0, 0, false);
                return;
            }
            method = request_line.substr(0, sp1);
            target = request_line.substr(sp1 + 1, sp2 - sp1 - 1);
        }
        const bool is_options = method == "OPTIONS";
        const bool is_post = method == "POST";

        std::string path, query;
        size_t qmark = target.find('?');
        if (qmark == std::string::npos) path = target;
        else {
            path = target.substr(0, qmark);
            query = target.substr(qmark + 1);
        }
        std::string query_token;
        int qwidth = 0, qheight = 0, qtw = 0, qth = 0;
        std::string qengine;
        parse_query(query, query_token, qwidth, qheight, qtw, qth, qengine);

        long long content_length = -1;
        int width = qwidth, height = qheight;
        bool keep_alive = true;
        std::string header_token;
        std::string frame_base;
        std::string allow_origin;

        std::string line;
        while (conn.read_line(line)) {
            if (line.empty()) break;
            auto colon = line.find(':');
            if (colon == std::string::npos) continue;
            std::string key = line.substr(0, colon);
            for (auto& c : key) c = static_cast<char>(::tolower(static_cast<unsigned char>(c)));
            size_t vs = colon + 1;
            while (vs < line.size() && line[vs] == ' ') ++vs;
            const std::string value = line.substr(vs);
            if (key == "content-length") content_length = atoll(value.c_str());
            else if (key == "x-aniwebscale-token") header_token = value;
            else if (key == "x-frame-base") frame_base = value;
            else if (key == "origin" && allows_origin(value)) allow_origin = value;
            else if (key == "x-frame-width" && width == 0) width = atoi(value.c_str());
            else if (key == "x-frame-height" && height == 0) height = atoi(value.c_str());
            else if (key == "connection") {
                std::string v = value;
                for (auto& c : v) c = static_cast<char>(::tolower(static_cast<unsigned char>(c)));
                keep_alive = v.find("close") == std::string::npos;
            }
        }

        if (is_options) {
            write_response(fd, 204, "", nullptr, 0, 0, 0, keep_alive, allow_origin);
            if (!keep_alive) return;
            continue;
        }

        if (!is_post || path != "/upscale") {
            write_response(fd, 404, "not found", nullptr, 0, 0, 0, false, allow_origin);
            return;
        }
        const std::string presented_token = header_token.empty() ? query_token : header_token;
        if (!constant_time_equals(presented_token, token_)) {
            write_response(fd, 403, "forbidden", nullptr, 0, 0, 0, false, allow_origin);
            return;
        }
        if (width <= 0 || height <= 0 || width > MAX_FRAME_DIM || height > MAX_FRAME_DIM
            || content_length != static_cast<long long>(width) * height * 4) {
            write_response(fd, 400, "bad request: width/height/content-length mismatch",
                           nullptr, 0, 0, 0, false, allow_origin);
            return;
        }
        if (content_length > MAX_BODY) {
            write_response(fd, 413, "payload too large", nullptr, 0, 0, 0, false, allow_origin);
            return;
        }

        if (!conn.read_exact(body, static_cast<size_t>(content_length))) return;

        int out_w = 0, out_h = 0;
        std::string err;
        std::string err_stage;
        FrameUpdate update;
        const auto end = frame_base.data() + frame_base.size();
        const auto parsed = std::from_chars(frame_base.data(), end, update.base);
        if (parsed.ec != std::errc{} || parsed.ptr != end) update.base = 0;
        const int rc = handler_.handle_frame(body.data(), width, height, qtw, qth, out, out_w, out_h, err, err_stage, qengine, update);
        if (rc != 0) {
            const std::string detail = err_stage.empty()
                ? "upscale failed: " + err
                : "upscale failed (" + err_stage + "): " + err;
            write_response(fd, 500, detail, nullptr, 0, 0, 0, false, allow_origin);
            return;
        }
        if (update.id > 1 && update.base && frame_base == std::to_string(update.base) &&
            update.width > 0 && update.height > 0 && update.x >= 0 && update.y >= 0 &&
            update.width <= out_w - update.x && update.height <= out_h - update.y &&
            (update.width < out_w || update.height < out_h) && out.size() == size_t(out_w) * out_h * 4) {
            const size_t row_bytes = size_t(update.width) * 4;
            for (int y = 0; y < update.height; ++y) {
                const size_t src = (size_t(update.y + y) * out_w + update.x) * 4;
                std::memmove(out.data() + row_bytes * y, out.data() + src, row_bytes);
            }
            out.resize(row_bytes * update.height);
        } else {
            update.width = 0;
        }
        write_response(fd, 200, "", out.data(), static_cast<long long>(out.size()),
                       out_w, out_h, keep_alive, allow_origin, update);
        if (!keep_alive) return;
        constexpr size_t retention_limit = 16 * 1024 * 1024;
        if (body.capacity() > retention_limit) std::vector<unsigned char>().swap(body);
        if (out.capacity() > retention_limit) std::vector<unsigned char>().swap(out);
    }
}

HttpTransport::~HttpTransport() {
    stop();
}

bool HttpTransport::start(std::string& err) {
    if (listen_fd_ >= 0) {
        err = "HTTP transport is already running";
        return false;
    }
    listen_fd_ = ::socket(AF_INET, SOCK_STREAM, 0);
    if (listen_fd_ < 0) { err = "socket() failed"; return false; }
    int one = 1;
    ::setsockopt(listen_fd_, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (::bind(listen_fd_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        err = std::string("bind(127.0.0.1:0) failed: ") + strerror(errno);
        ::close(listen_fd_);
        listen_fd_ = -1;
        return false;
    }
    if (::listen(listen_fd_, 8) != 0) {
        err = std::string("listen() failed: ") + strerror(errno);
        ::close(listen_fd_);
        listen_fd_ = -1;
        return false;
    }
    sockaddr_in bound{};
    socklen_t bound_len = sizeof(bound);
    if (::getsockname(listen_fd_, reinterpret_cast<sockaddr*>(&bound), &bound_len) != 0) {
        err = "getsockname() failed";
        ::close(listen_fd_);
        listen_fd_ = -1;
        return false;
    }
    port_ = ntohs(bound.sin_port);

    std::random_device rd;
    unsigned char raw[32];
    for (auto& b : raw) b = static_cast<unsigned char>(rd());
    static const char* hex = "0123456789abcdef";
    token_.clear();
    token_.reserve(64);
    for (unsigned char b : raw) {
        token_.push_back(hex[b >> 4]);
        token_.push_back(hex[b & 0xf]);
    }

    stop_ = false;
    thread_ = std::thread([this] { accept_loop(); });
    fprintf(stderr, "[http] loopback transport on 127.0.0.1:%u\n", port_);
    return true;
}

void HttpTransport::accept_loop() {
    constexpr size_t max_connections = 32;
    constexpr auto ACCEPT_RETRY_DELAY = std::chrono::milliseconds(20);
    while (!stop_) {
        int conn = ::accept(listen_fd_, nullptr, nullptr);
        if (conn < 0) {
            const int code = errno;
            if (stop_ || code == EBADF || code == EINVAL || code == ENOTSOCK) break;
            if (code == EMFILE || code == ENFILE || code == ENOBUFS || code == ENOMEM) {
                std::this_thread::sleep_for(ACCEPT_RETRY_DELAY);
            }
            continue;
        }
        connections_.erase(std::remove_if(connections_.begin(), connections_.end(),
            [](const auto& connection) {
                if (!connection->finished.load()) return false;
                connection->thread.join();
                return true;
            }), connections_.end());
        if (stop_ || connections_.size() >= max_connections) {
            ::close(conn);
            continue;
        }
        int nodelay = 1;
        ::setsockopt(conn, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
        auto connection = std::make_unique<Connection>(conn);
        auto* worker = connection.get();
        connections_.push_back(std::move(connection));
        try {
            worker->thread = std::thread([this, worker, conn] {
                try {
                    handle_conn(conn);
                } catch (const std::exception& error) {
                    fprintf(stderr, "[http] connection failed: %s\n", error.what());
                }
                {
                    std::lock_guard<std::mutex> lock(worker->mutex);
                    ::close(worker->fd);
                    worker->fd = -1;
                }
                worker->finished = true;
            });
        } catch (const std::system_error& error) {
            fprintf(stderr, "[http] could not start connection worker: %s\n", error.what());
            ::close(conn);
            connections_.pop_back();
        }
    }
}

void HttpTransport::stop() {
    {
        std::lock_guard lock(origins_mutex_);
        page_origins_.clear();
    }
    stop_ = true;
    if (listen_fd_ >= 0) {
        ::shutdown(listen_fd_, SHUT_RDWR);
    }
    if (thread_.joinable()) thread_.join();
    if (listen_fd_ >= 0) {
        ::close(listen_fd_);
        listen_fd_ = -1;
    }
    for (const auto& connection : connections_) {
        std::lock_guard<std::mutex> lock(connection->mutex);
        if (connection->fd >= 0) ::shutdown(connection->fd, SHUT_RDWR);
    }
    for (const auto& connection : connections_) connection->thread.join();
    connections_.clear();
}

}

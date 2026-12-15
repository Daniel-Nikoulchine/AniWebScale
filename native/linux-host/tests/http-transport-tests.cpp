#include "http-transport.h"

#include <arpa/inet.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <chrono>
#include <cstdio>
#include <memory>
#include <stdexcept>

namespace {
void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

class Socket {
public:
    explicit Socket(int port) {
        fd = ::socket(AF_INET, SOCK_STREAM, 0);
        require(fd >= 0, "socket failed");
        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_port = htons(port);
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        if (::connect(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) {
            ::close(fd);
            throw std::runtime_error("connect failed");
        }
    }
    ~Socket() { ::close(fd); }
    Socket(const Socket&) = delete;
    Socket& operator=(const Socket&) = delete;

    void send(const std::string& data) const {
        size_t sent = 0;
        while (sent < data.size()) {
            const auto count = ::send(fd, data.data() + sent, data.size() - sent, MSG_NOSIGNAL);
            require(count > 0, "request send failed");
            sent += static_cast<size_t>(count);
        }
    }

    std::string receive(size_t size) const {
        std::string data(size, '\0');
        size_t received = 0;
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
        while (received < size) {
            const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                deadline - std::chrono::steady_clock::now()).count();
            require(remaining > 0, "response timed out");
            pollfd descriptor{fd, POLLIN, 0};
            require(::poll(&descriptor, 1, static_cast<int>(remaining)) > 0,
                    "another keep-alive connection blocked the response");
            const auto count = ::recv(fd, data.data() + received, size - received, 0);
            require(count > 0, "response connection closed");
            received += static_cast<size_t>(count);
        }
        return data;
    }

    void expect_frame(const std::string& frame) const {
        std::string header;
        while (header.size() < 4096 && (header.size() < 4 || header.substr(header.size() - 4) != "\r\n\r\n")) {
            header += receive(1);
        }
        require(header.find("HTTP/1.1 200 OK\r\n") == 0, "unexpected HTTP status");
        require(header.find("Content-Length: 4\r\n") != std::string::npos, "unexpected frame size");
        require(receive(4) == frame, "frame bytes changed");
    }

private:
    int fd;
};

class EchoHandler final : public aniwebscale::UpscaleHandler {
    int handle_frame(const unsigned char* rgba, int, int, int, int,
                     std::vector<unsigned char>& out, int& width, int& height,
                     std::string&, std::string&, const std::string&, aniwebscale::FrameUpdate&) override {
        out.assign(rgba, rgba + 4);
        width = height = 1;
        return 0;
    }
};

std::string request(const aniwebscale::HttpTransport& transport, const std::string& body) {
    return "POST /upscale?token=" + transport.token()
        + "&w=1&h=1 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\n" + body;
}

void test_connections() {
    EchoHandler handler;
    aniwebscale::HttpTransport transport(handler);
    std::string error;
    require(transport.start(error), "transport start failed");
    const auto first_token = transport.token();
    Socket first(transport.port());
    first.send(request(transport, "ABCD"));
    first.expect_frame("ABCD");

    Socket idle(transport.port());
    std::vector<std::unique_ptr<Socket>> parallel;
    for (int index = 0; index < 8; ++index) {
        auto socket = std::make_unique<Socket>(transport.port());
        socket->send(request(transport, std::string(4, static_cast<char>('a' + index))));
        parallel.push_back(std::move(socket));
    }
    for (int index = 0; index < 8; ++index) {
        parallel[index]->expect_frame(std::string(4, static_cast<char>('a' + index)));
    }
    first.send(request(transport, "EFGH"));
    first.expect_frame("EFGH");
    parallel.clear();

    for (int index = 0; index < 80; ++index) {
        Socket socket(transport.port());
        socket.send(request(transport, "IJKL"));
        socket.expect_frame("IJKL");
    }

    Socket incomplete(transport.port());
    incomplete.send(request(transport, "M"));
    const auto before_stop = std::chrono::steady_clock::now();
    transport.stop();
    require(std::chrono::steady_clock::now() - before_stop < std::chrono::seconds(1),
            "stop waited for idle connections");
    transport.stop();

    require(transport.start(error), "transport restart failed");
    require(transport.token().size() == 64 && transport.token() != first_token,
            "restart did not generate a fresh token");
    Socket restarted(transport.port());
    restarted.send(request(transport, "NOPQ"));
    restarted.expect_frame("NOPQ");
}
}

int main() {
    try {
        test_connections();
        std::puts("PASS: concurrent requests, idle keep-alive, connection churn, stop and restart");
        return 0;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "FAIL: %s\n", error.what());
        return 1;
    }
}

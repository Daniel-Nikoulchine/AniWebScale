#pragma once

#include <Windows.h>

#include <optional>
#include <string>
#include <string_view>

namespace anime4k::win32 {

class UniqueHandle {
 public:
  UniqueHandle() = default;
  explicit UniqueHandle(HANDLE handle) : handle_(handle) {}
  ~UniqueHandle() { reset(); }
  UniqueHandle(const UniqueHandle&) = delete;
  UniqueHandle& operator=(const UniqueHandle&) = delete;
  UniqueHandle(UniqueHandle&& other) noexcept : handle_(other.release()) {}
  UniqueHandle& operator=(UniqueHandle&& other) noexcept {
    if (this != &other) reset(other.release());
    return *this;
  }
  [[nodiscard]] HANDLE get() const noexcept { return handle_; }
  [[nodiscard]] explicit operator bool() const noexcept { return handle_ != nullptr && handle_ != INVALID_HANDLE_VALUE; }
  [[nodiscard]] HANDLE release() noexcept {
    const HANDLE result = handle_;
    handle_ = nullptr;
    return result;
  }
  void reset(HANDLE replacement = nullptr) noexcept {
    if (handle_ != nullptr && handle_ != INVALID_HANDLE_VALUE) CloseHandle(handle_);
    handle_ = replacement;
  }

 private:
  HANDLE handle_{};
};

[[nodiscard]] std::string last_error_message(DWORD error = GetLastError());
[[nodiscard]] std::wstring executable_directory();
[[nodiscard]] std::wstring utf8_to_wide(std::string_view value);
[[nodiscard]] std::string wide_to_utf8(std::wstring_view value);
[[nodiscard]] std::wstring current_user_sid();
[[nodiscard]] std::optional<std::string> read_text_file(const std::wstring& path);
[[nodiscard]] bool is_process_running(DWORD process_id) noexcept;
void debug_log(std::string_view component, std::string_view message) noexcept;

}

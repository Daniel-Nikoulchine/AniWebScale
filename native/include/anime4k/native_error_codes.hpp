#pragma once

namespace anime4k::protocol::native_errors {

inline constexpr char kInvalidJson[] = "invalid_json";
inline constexpr char kUnknownType[] = "unknown_type";
inline constexpr char kMessageTooLarge[] = "message_too_large";
inline constexpr char kInvalidRequest[] = "invalid_request";
inline constexpr char kInvalidData[] = "invalid_data";
inline constexpr char kInferenceFailed[] = "inference_failed";
inline constexpr char kDmaBufUnsupported[] = "dma_buf_unsupported";
inline constexpr char kShmPathRejected[] = "shm_path_rejected";
inline constexpr char kShmOpenFailed[] = "shm_open_failed";
inline constexpr char kShmReadFailed[] = "shm_read_failed";
inline constexpr char kShmWriteFailed[] = "shm_write_failed";
inline constexpr char kShmWriteIncomplete[] = "shm_write_incomplete";

}

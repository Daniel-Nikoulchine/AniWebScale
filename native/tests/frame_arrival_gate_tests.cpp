#include "anime4k/enhancement_modes.hpp"
#include "anime4k/frame_arrival_gate.hpp"

#include <atomic>
#include <cstddef>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <memory>
#include <mutex>
#include <string_view>
#include <thread>

namespace {

using anime4k::capture::FrameArrivalGate;
using anime4k::capture::take_newest_frame;

constexpr std::size_t kPoolCapacity = 3;
int failures = 0;

void expect(bool condition, const char* message) {
  if (!condition) {
    std::cerr << "FAILED: " << message << '\n';
    ++failures;
  }
}

class FramePool {
 public:
  bool deliver(int id) {
    std::scoped_lock lock(mutex_);
    if (frames_.size() == kPoolCapacity) return false;
    frames_.push_back(id);
    return true;
  }
  std::unique_ptr<int> next() {
    std::scoped_lock lock(mutex_);
    if (frames_.empty()) return nullptr;
    auto frame = std::make_unique<int>(frames_.front());
    frames_.pop_front();
    return frame;
  }
  std::size_t size() {
    std::scoped_lock lock(mutex_);
    return frames_.size();
  }

 private:
  std::mutex mutex_;
  std::deque<int> frames_;
};

void arrive(FrameArrivalGate& gate, std::mutex& mutex, FramePool& pool, int& consumed, int& discarded) {
  gate.arrive(mutex, [&](std::unique_lock<std::mutex>&) {
    const auto frame = take_newest_frame(
        [&pool] { return pool.next(); }, [&discarded](const auto&) { ++discarded; });
    if (frame != nullptr) consumed = *frame;
  });
}

void test_frames_arriving_during_render_are_consumed_afterwards() {
  FrameArrivalGate gate;
  std::mutex mutex;
  FramePool pool;
  int consumed = 0;
  int discarded = 0;
  {
    std::scoped_lock rendering(mutex);
    std::thread callback([&] {
      for (int id = 1; id <= 3; ++id) {
        expect(pool.deliver(id), "the pool accepts frames up to its capacity");
        arrive(gate, mutex, pool, consumed, discarded);
      }
    });
    callback.join();
    expect(consumed == 0, "a callback never waits for the renderer");
    expect(!pool.deliver(4), "a full pool blocks further capture events");
  }
  gate.resume(mutex, [&](std::unique_lock<std::mutex>&) {
    const auto frame = take_newest_frame(
        [&pool] { return pool.next(); }, [&discarded](const auto&) { ++discarded; });
    if (frame != nullptr) consumed = *frame;
  });
  expect(consumed == 3, "the newest deferred frame is consumed after rendering");
  expect(discarded == 2, "superseded frames are returned to the pool");
  expect(pool.size() == 0, "no backlog remains in the pool");
  expect(pool.deliver(5), "capture continues after the renderer was busy");
}

void test_resume_without_deferred_frames_is_idle() {
  FrameArrivalGate gate;
  std::mutex mutex;
  int calls = 0;
  const auto count = [&](std::unique_lock<std::mutex>&) { ++calls; };
  gate.resume(mutex, count);
  expect(calls == 0, "resume without a deferred arrival does nothing");
  gate.arrive(mutex, count);
  gate.resume(mutex, count);
  expect(calls == 1, "a consumed arrival is not repeated");
  {
    std::scoped_lock rendering(mutex);
    std::thread([&] { gate.arrive(mutex, count); }).join();
  }
  gate.reset();
  gate.resume(mutex, count);
  expect(calls == 1, "reset forgets arrivals of a released capture");
}

void test_concurrent_rendering_never_strands_a_frame() {
  FrameArrivalGate gate;
  std::mutex mutex;
  FramePool pool;
  int consumed = 0;
  int discarded = 0;
  constexpr int kFrames = 50000;
  std::atomic_bool finished{false};
  std::thread callback([&] {
    for (int id = 1; id <= kFrames; ++id) {
      while (!pool.deliver(id)) std::this_thread::yield();
      arrive(gate, mutex, pool, consumed, discarded);
    }
    finished = true;
  });
  bool last_pass = false;
  while (!last_pass) {
    last_pass = finished;
    { std::scoped_lock rendering(mutex); }
    gate.resume(mutex, [&](std::unique_lock<std::mutex>&) {
      const auto frame = take_newest_frame(
          [&pool] { return pool.next(); }, [&discarded](const auto&) { ++discarded; });
      if (frame != nullptr) consumed = *frame;
    });
  }
  callback.join();
  expect(consumed == kFrames, "the final frame is always consumed");
  expect(pool.size() == 0, "concurrent rendering leaves no backlog");
}

void test_enhancement_modes() {
  for (const std::string_view mode : {"AA_FAST", "BB_FAST", "CA_FAST"}) {
    expect(anime4k::protocol::is_enhancement_mode(mode), "fast modes are supported");
  }
  expect(!anime4k::protocol::is_enhancement_mode("REALESRGAN"), "Real-ESRGAN is not a D3D11 mode");
  expect(!anime4k::protocol::is_enhancement_mode(""), "an empty mode is rejected");
}

}

int main() {
  test_frames_arriving_during_render_are_consumed_afterwards();
  test_resume_without_deferred_frames_is_idle();
  test_concurrent_rendering_never_strands_a_frame();
  test_enhancement_modes();
  if (failures != 0) {
    std::cerr << failures << " test(s) failed\n";
    return EXIT_FAILURE;
  }
  std::cout << "All frame arrival and mode tests passed\n";
  return EXIT_SUCCESS;
}

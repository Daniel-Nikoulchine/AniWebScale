#pragma once

#include <atomic>
#include <mutex>
#include <utility>

namespace anime4k::capture {

class FrameArrivalGate {
 public:
  template <typename Consume>
  void arrive(std::mutex& mutex, Consume&& consume) {
    pending_.store(true);
    resume(mutex, std::forward<Consume>(consume));
  }

  template <typename Consume>
  void resume(std::mutex& mutex, Consume&& consume) {
    while (pending_.load()) {
      std::unique_lock lock(mutex, std::try_to_lock);
      if (!lock.owns_lock()) return;
      if (pending_.exchange(false)) consume(lock);
    }
  }

  void reset() noexcept { pending_.store(false); }

 private:
  std::atomic_bool pending_{false};
};

template <typename Next, typename Discard>
[[nodiscard]] auto take_newest_frame(Next&& next, Discard&& discard) {
  auto newest = next();
  if (newest == nullptr) return newest;
  for (auto candidate = next(); candidate != nullptr; candidate = next()) {
    discard(newest);
    newest = std::move(candidate);
  }
  return newest;
}

}

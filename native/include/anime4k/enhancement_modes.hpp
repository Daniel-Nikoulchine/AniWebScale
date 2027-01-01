#pragma once

#include <algorithm>
#include <array>
#include <string_view>

namespace anime4k::protocol {

inline constexpr std::array<std::string_view, 10> kEnhancementModes{
    "OFF", "A", "B", "C", "AA", "BB", "CA", "AA_FAST", "BB_FAST", "CA_FAST"};

[[nodiscard]] constexpr bool is_enhancement_mode(std::string_view value) noexcept {
  return std::find(kEnhancementModes.begin(), kEnhancementModes.end(), value) != kEnhancementModes.end();
}

}

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>

using Key = uint64_t;
using Grid = std::vector<Key>;
using Frame = std::vector<uint32_t>;
constexpr int layers = 18;
using Counts = std::array<size_t, layers>;

static void expand(Grid& grid, Grid& scratch, int width, int height) {
    const int stride = width + 2;
    for (int y = 1; y <= height; ++y) {
        for (int x = 1; x <= width; ++x) {
            int i = y * stride + x;
            scratch[i] = grid[i - 1] * 0x9e3779b185ebca87ULL + grid[i] + grid[i + 1] * 0xc2b2ae3d27d4eb4fULL;
        }
    }
    for (int y = 1; y <= height; ++y) {
        for (int x = 1; x <= width; ++x) {
            int i = y * stride + x;
            grid[i] = scratch[i - stride] * 0x165667b19e3779f9ULL + scratch[i] + scratch[i + stride] * 0x85ebca77c2b2ae63ULL;
        }
    }
}

static Counts compare(const Frame& previous, const Frame& current, int width, int height) {
    const size_t pitch = width + 2;
    Grid a(pitch * (height + 2)), b(a.size()), scratch(a.size());
    for (size_t i = 0; i < current.size(); ++i) {
        size_t j = i + 2 * (i / width) + pitch + 1;
        a[j] = Key(previous[i]) + 1;
        b[j] = Key(current[i]) + 1;
    }
    size_t capacity = 1;
    while (capacity < 2 * current.size()) capacity *= 2;
    Grid table(capacity);
    Counts counts{};
    for (size_t layer = 0; layer < layers; ++layer) {
        expand(a, scratch, width, height);
        expand(b, scratch, width, height);
        std::fill(table.begin(), table.end(), 0);
        auto slot = [&](Key key) -> Key& {
            size_t index = ((key ^ (key >> 32)) * 0x9e3779b185ebca87ULL >> 16) & (capacity - 1);
            while (table[index] && table[index] != key) index = (index + 1) & (capacity - 1);
            return table[index];
        };
        for (Key key : a) slot(key) = key;
        for (Key key : b) counts[layer] += slot(key) != key;
    }
    return counts;
}

int main(int argc, char** argv) {
    if (argc != 5) return 1;
    int width = std::atoi(argv[1]), height = std::atoi(argv[2]);
    int warmup = std::atoi(argv[3]), frames = std::atoi(argv[4]);
    if (width < 1 || height < 1 || width > 16384 || height > 16384 || warmup < 1 || frames < 1) return 1;
    constexpr int batch = 12;
    std::vector<Frame> input(batch + 1, Frame(size_t(width) * height));
    auto read = [](Frame& frame) {
        return std::fread(frame.data(), sizeof(uint32_t), frame.size(), stdin) == frame.size();
    };
    for (int i = 0; i < warmup; ++i) if (!read(input.front())) return 2;
    Counts total{};
    for (int start = 0; start < frames; start += batch) {
        int count = std::min(batch, frames - start);
        for (int i = 1; i <= count; ++i) if (!read(input[i])) return 2;
        std::array<Counts, batch> results{};
        #pragma omp parallel for
        for (int i = 0; i < count; ++i) results[i] = compare(input[i], input[i + 1], width, height);
        for (auto& counts : results)
            for (int i = 0; i < layers; ++i) total[i] += counts[i];
        input[0].swap(input[count]);
        if (start % 240 == 0) std::fprintf(stderr, "%d/%d\n", start + count, frames);
    }
    std::printf("[");
    for (int i = 0; i < layers; ++i) std::printf("%s%zu", i ? "," : "", total[i]);
    std::puts("]");
}

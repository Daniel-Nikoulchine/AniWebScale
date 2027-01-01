#include "process-tuning.h"

#include <sched.h>
#include <sys/resource.h>
#include <unistd.h>

#include <cstdio>
#include <cstring>
#include <filesystem>
#include <string>

namespace aniwebscale {

void apply_cpu_affinity_and_nice() {
    cpu_set_t set;
    CPU_ZERO(&set);
    int ncpus = (int)sysconf(_SC_NPROCESSORS_ONLN);
    for (int c = 2; c < ncpus; ++c) CPU_SET(c, &set);
    if (sched_setaffinity(0, sizeof(set), &set) == 0) {
        fprintf(stderr, "[host] affinity set to cores 2-%d\n", ncpus - 1);
    }
    setpriority(PRIO_PROCESS, 0, -5);
    fprintf(stderr, "[host] nice=%d (negative needs root/cap)\n", getpriority(PRIO_PROCESS, 0));
}

void log_gpu_governor_levels() {
    std::error_code ec;
    if (!std::filesystem::exists("/sys/class/drm", ec) || ec) return;
    for (const auto& entry : std::filesystem::directory_iterator("/sys/class/drm", ec)) {
        if (ec) return;
        if (!entry.is_directory()) continue;
        const std::string name = entry.path().filename().string();
        if (name.rfind("card", 0) != 0 || name.find('-') != std::string::npos) continue;
        const std::string lvl_path = entry.path().string() + "/device/power_dpm_force_performance_level";
        if (FILE* f = fopen(lvl_path.c_str(), "r")) {
            char lvl[32] = {};
            if (fgets(lvl, sizeof(lvl), f)) {
                lvl[strcspn(lvl, "\n")] = 0;
                fprintf(stderr, "[host] %s power_dpm_force_performance_level=%s\n", name.c_str(), lvl);
            }
            fclose(f);
        }
    }
}

}

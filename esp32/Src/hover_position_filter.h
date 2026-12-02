#pragma once

#include <cmath>
#include <cstdint>

class HoverPositionFilter {
public:
  void reset(float rawMeters, uint32_t frameMs) {
    rawMeters_ = rawMeters;
    filteredMeters_ = rawMeters;
    frameMs_ = frameMs;
    initialized_ = true;
  }

  float update(float rawMeters, uint32_t frameMs) {
    if (!std::isfinite(rawMeters)) return filteredMeters_;
    if (!initialized_) {
      reset(rawMeters, frameMs);
      return filteredMeters_;
    }

    const uint32_t elapsedMs = frameMs - frameMs_;
    if (elapsedMs == 0 || elapsedMs > INT32_MAX) return filteredMeters_;

    // Validate consecutive odometer samples independently of smoothing lag.
    // Bound the allowance after a gap so one bad frame cannot rebase position.
    const uint32_t boundedMs = elapsedMs < 250 ? elapsedMs : 250;
    const float maxStepMeters = 0.02f + 0.00225f * boundedMs;
    if (std::fabs(rawMeters - rawMeters_) > maxStepMeters) return filteredMeters_;

    frameMs_ = frameMs;
    rawMeters_ = rawMeters;
    filteredMeters_ += 0.25f * (rawMeters - filteredMeters_);
    return filteredMeters_;
  }

private:
  bool initialized_ = false;
  uint32_t frameMs_ = 0;
  float rawMeters_ = 0.0f;
  float filteredMeters_ = 0.0f;
};

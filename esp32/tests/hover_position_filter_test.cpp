#include "../Src/hover_position_filter.h"

#include <cassert>
#include <cmath>

int main() {
  HoverPositionFilter filter;
  filter.reset(3.647f, 1000);

  // Dense replay of the late opening segment. The old filter stopped accepting
  // frames when smoothing lag exceeded the per-frame movement allowance.
  float position = 0.0f;
  for (uint32_t i = 1; i <= 56; ++i) {
    position = filter.update(3.647f + 0.012f * i, 1000 + 20 * i);
  }
  assert(std::fabs(position - 4.315f) < 0.05f);
  assert(filter.update(0.1f, 2140) == position);
  assert(filter.update(4.319f, 2120) == position);
  assert(filter.update(4.319f, 2110) == position);
  assert(filter.update(4.319f, 2160) > position);

  // A physical limit can rebase both the odometer and the filtered position.
  filter.reset(4.45f, 2200);
  assert(filter.update(4.45f, 2200) == 4.45f);
  assert(filter.update(4.43f, 2220) < 4.45f);

  filter.reset(1.0f, UINT32_MAX - 9);
  assert(filter.update(1.02f, 10) > 1.0f);
}

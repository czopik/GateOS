#pragma once

// Wspolne limity ruchu dla walidacji firmware i podgladu UI (motion-phase.js).
// Wartosci musza pozostac zgodne z MOTION_LIMITS po stronie frontendu.
namespace MotionLimits {
constexpr float kMinZoneM = 0.05f;          // 5 cm
constexpr float kZoneMaxPct = 0.35f;        // 35% D na strefe (efektywna)
constexpr float kSumWarnPct = 0.55f;        // ostrzezenie (nie blokuje)
constexpr float kSumErrPct = 0.75f;         // blad
constexpr int kForceMinPct = 30;            // ostrzezenie; runtime d_stop i tak clampuje
constexpr int kForceMaxPct = 100;
constexpr float kHoverLeadFactor = 1.5f;    // tylko hover_uart
constexpr int kMinSpeedFloor = 20;          // ostrzezenie
constexpr float kMinSpeedMaxPct = 0.5f;     // ostrzezenie
constexpr int kMaxSpeedMin = 20;
constexpr int kMaxSpeedAbsMax = 2000;
constexpr float kRampTimeMinMs = 50.0f;
constexpr float kRampTimeMaxMs = 5000.0f;

// Etap 2C: model trybu prostego.  Wartosci musza byc zgodne z UI.
constexpr int kSimpleSpeedPctMin = 10;
constexpr int kSimpleSpeedPctMax = 100;
constexpr int kSimpleDefaultSpeedPctOpen = 60;
constexpr int kSimpleDefaultSpeedPctClose = 60;
constexpr int kSimpleDefaultForcePct = 55;
constexpr int kSimpleDefaultMinSpeed = 60;
constexpr float kSimpleRampPctSoft = 0.12f;
constexpr float kSimpleRampPctBalanced = 0.09f;
constexpr float kSimpleRampPctDynamic = 0.06f;
constexpr float kSimpleBrakePctSoft = 0.12f;     // effective, before 1.5x lead
constexpr float kSimpleBrakePctBalanced = 0.09f;
constexpr float kSimpleBrakePctDynamic = 0.06f;
constexpr int kSimpleForceSoft = 45;
constexpr int kSimpleForceBalanced = 60;
constexpr int kSimpleForceDynamic = 75;
constexpr float kSimpleMinSpeedPctSoft = 0.20f;
constexpr float kSimpleMinSpeedPctBalanced = 0.25f;
constexpr float kSimpleMinSpeedPctDynamic = 0.30f;
}  // namespace MotionLimits

(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.MotionPhase = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Wspolne stale: UI (podglad) i walidacja firmware musza uzywac tych samych.
  var MOTION_LIMITS = {
    minRampCm: 5,
    minBrakeCm: 5,
    zoneMaxPct: 35,
    sumWarnPct: 55,
    sumErrPct: 75,
    forceMinPct: 30,
    forceMaxPct: 100,
    leadFactor: 1.5
  };

  function phaseModel(input) {
    input = input || {};
    var out = {
      ok: true,
      approx: false,
      errors: [],
      warnings: [],
      segments: null,
      percents: null
    };
    var finite = function (v) { return typeof v === 'number' && Number.isFinite(v); };

    var D = finite(input.D_cm) ? Math.max(0, input.D_cm) : 0;
    if (!(D > 0)) {
      out.ok = false;
      out.errors.push('brak_kalibracji_dystansu');
      return out;
    }

    var lf = finite(input.leadFactor) ? Math.min(2, Math.max(1, input.leadFactor)) : MOTION_LIMITS.leadFactor;
    var v = finite(input.speedCmS) && input.speedCmS > 0 ? input.speedCmS : null;
    if (v === null) out.approx = true;

    // 1) Start / rozpędzanie
    var rawS = 0;
    if (input.rampMode === 'time') {
      if (v !== null && finite(input.rampTimeMs) && input.rampTimeMs > 0) {
        rawS = v * (input.rampTimeMs / 1000);
      } else {
        out.warnings.push('rampa_czasowa_bez_predkosci');
        out.approx = true;
      }
    } else if (!finite(input.S_cm)) {
      out.warnings.push('brak_wartosci_rampy');
    } else {
      rawS = Math.max(0, input.S_cm);
    }
    if (rawS > D) out.errors.push('rampa_dluzsza_niz_przejazd');
    var S = Math.min(D, Math.max(0, rawS));
    if (S === 0) out.warnings.push('start_bez_rampy');

    // 2) Zwalnianie: nominalne -> efektywne (leadFactor + d_stop)
    var zNom = finite(input.Z_nom_cm) ? Math.max(0, input.Z_nom_cm) : 0;
    if (zNom > D) out.errors.push('zwalnianie_dluzsze_niz_przejazd');
    if (zNom > 0 && zNom < MOTION_LIMITS.minBrakeCm) {
      out.warnings.push('zwalnianie_ponizej_5_cm');
    }

    var force = finite(input.forcePct)
      ? Math.min(MOTION_LIMITS.forceMaxPct, Math.max(0, input.forcePct))
      : 55;
    if (force < MOTION_LIMITS.forceMinPct) {
      out.warnings.push('sila_ponizej_30_proc_jest_clampowana');
    }

    var f = Math.min(1.7, Math.max(0.3, force / 100));
    // Firmware liczy d_stop tylko gdy nominalna strefa > 0
    var dStop = (zNom > 0 && v !== null)
      ? ((v / 100) * (v / 100) / (2 * 0.8 * f)) * 100
      : 0;

    var leadDist = zNom * lf;
    if (leadDist > D) out.warnings.push('lead_poza_trasa');
    if (dStop > leadDist + 0.5) out.warnings.push('dstop_wydluza_hamowanie');
    if (v === null && zNom > 0) out.warnings.push('brak_pomiaru_predkosci');

    var rawZ = Math.max(leadDist, dStop);
    if (rawZ > D) out.warnings.push('z_eff_poza_trasa');
    var Z = Math.min(D, Math.max(0, rawZ));
    if (Z === 0) out.warnings.push('brak_strefy_zwalniania');

    // 3) Geometria na skali 0..D
    var overlap = Math.max(0, S + Z - D);
    var ride = Math.max(0, D - S - Z);
    var pct = function (x) { return (x / D) * 100; };
    out.percents = {
      start: pct(S),
      decel: pct(Z),
      ride: pct(ride),
      overlap: pct(overlap)
    };

    // 4) Reguly
    if (overlap > 0) out.errors.push('strefy_koliduja');
    var sum = S + Z;
    if (sum > (MOTION_LIMITS.sumErrPct / 100) * D) {
      out.errors.push('suma_stref_ponad_75_proc');
    } else if (sum > (MOTION_LIMITS.sumWarnPct / 100) * D) {
      out.warnings.push('jazda_ponizej_45_proc');
    }
    if (ride === 0 && overlap === 0) out.warnings.push('brak_fazy_jazdy');
    if (S > (MOTION_LIMITS.zoneMaxPct / 100) * D) out.warnings.push('rampa_ponad_35_proc');
    if (Z > (MOTION_LIMITS.zoneMaxPct / 100) * D) out.warnings.push('zwalnianie_ponad_35_proc');

    out.ok = out.errors.length === 0;
    out.segments = { D: D, S: S, rawS: rawS, Z: Z, zNom: zNom, leadDist: leadDist, dStop: dStop, ride: ride, overlap: overlap };
    return out;
  }

  // ---- Port logiki presetow z firmware (ConfigManager::motionProfile) ----
  // Uzywane tylko do podgladu, gdy motion.expert = false.
  function normalizeLabel(value) {
    return (value == null ? '' : String(value)).toLowerCase();
  }

  function ensurePositive(value, fallback) {
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  function mapSpeedLabel(label, fallback) {
    var v = normalizeLabel(label);
    var fb = Number.isFinite(fallback) ? fallback : 220;
    if (v === 'slow') return Math.max(20, Math.min(fb, 160));
    if (v === 'normal') return Math.max(40, Math.min(fb, 240));
    if (v === 'fast') return Math.max(60, Math.min(fb, 320));
    if (v === 'dynamic') return Math.max(80, Math.min(fb, 360));
    return fb;
  }

  function mapMinSpeed(feel) {
    var v = normalizeLabel(feel);
    if (v === 'soft') return 40;
    if (v === 'normal') return 60;
    if (v === 'strong') return 80;
    return 50;
  }

  function deriveRamp(label, maxDistanceM) {
    var v = normalizeLabel(label);
    var D = ensurePositive(maxDistanceM, 12.0);
    var out = { mode: 'distance', value: D * 0.12 };
    if (v === 'soft') {
      out.mode = 'distance';
      out.value = D * 0.2;
    } else if (v === 'dynamic') {
      out.mode = 'time';
      out.value = 420.0;
    }
    if (out.mode === 'distance' && out.value > D) out.value = D;
    if (out.mode === 'time' && out.value < 50) out.value = 50;
    if (out.mode === 'distance' && out.value < 0.1) out.value = 0.1;
    return out;
  }

  function deriveBraking(label, maxDistanceM) {
    var v = normalizeLabel(label);
    var D = ensurePositive(maxDistanceM, 12.0);
    var out = { startDistanceOpen: D * 0.1, startDistanceClose: D * 0.1, force: 55, mode: 'active' };
    if (v === 'close') {
      out.startDistanceOpen = D * 0.05;
      out.startDistanceClose = D * 0.05;
    } else if (v === 'early') {
      out.startDistanceOpen = D * 0.2;
      out.startDistanceClose = D * 0.2;
    }
    if (v === 'soft') {
      out.force = 30;
      out.mode = 'coast';
    } else if (v === 'strong') {
      out.force = 80;
      out.mode = 'hold';
    }
    var limit = D * 0.5;
    if (out.startDistanceOpen > limit) out.startDistanceOpen = limit;
    if (out.startDistanceClose > limit) out.startDistanceClose = limit;
    return out;
  }

  function deriveLegacyProfile(input) {
    input = input || {};
    var D_cm = Number.isFinite(input.D_cm) ? input.D_cm : 0;
    var D_m = D_cm / 100;
    var fallbackOpen = Number.isFinite(input.maxSpeedOpen) && input.maxSpeedOpen > 0 ? input.maxSpeedOpen : 220;
    var fallbackClose = Number.isFinite(input.maxSpeedClose) && input.maxSpeedClose > 0 ? input.maxSpeedClose : 220;
    var maxOpen = mapSpeedLabel(input.speedOpen, fallbackOpen);
    var maxClose = mapSpeedLabel(input.speedClose, fallbackClose);
    var minSpeed = mapMinSpeed(input.brakingFeel);
    var rampOpen = deriveRamp(input.accelSmoothness, D_m);
    var rampClose = deriveRamp(input.decelSmoothness, D_m);
    var braking = deriveBraking(input.slowdownDistance, D_m);
    var limitSpeed = Math.min(maxOpen, maxClose);
    if (limitSpeed <= 0) limitSpeed = Math.max(maxOpen, maxClose);
    if (minSpeed >= limitSpeed) minSpeed = Math.max(10, limitSpeed - 10);
    if (minSpeed <= 0) minSpeed = 10;
    return {
      maxSpeedOpen: maxOpen,
      maxSpeedClose: maxClose,
      minSpeed: minSpeed,
      rampOpen: rampOpen,
      rampClose: rampClose,
      braking: braking,
      derived: true
    };
  }

  return {
    phaseModel: phaseModel,
    deriveLegacyProfile: deriveLegacyProfile,
    MOTION_LIMITS: MOTION_LIMITS
  };
}));

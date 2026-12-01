const tokenKey = 'apiToken';
const core = window.GateOSWeb;
const logger = core.createLogger('settings');
const apiClient = core.createApiClient({ tokenKey, logger: core.createLogger('settings-api'), defaultTimeoutMs: 3000 });
const scheduler = core.createScheduler();
const inputs = Array.from(document.querySelectorAll('[data-path]'));
const inputByPath = new Map(inputs.map((input) => [input.dataset.path, input]));
const dirtyBar = document.getElementById('dirtyBar');
const pageEl = document.querySelector('.page');
const rawFloatValues = new WeakMap();
const toast = document.getElementById('toast');
const confirmModal = document.getElementById('confirmModal');
const confirmText = document.getElementById('confirmText');
const confirmYes = document.getElementById('confirmYes');
const confirmNo = document.getElementById('confirmNo');
const ledTestBtn = document.getElementById('ledTestBtn');
const ledStealthBtn = document.getElementById('ledStealthBtn');
const ledSegmentsInput = document.getElementById('ledSegments');
const gateZeroBtn = document.getElementById('gateZeroBtn');
const gateMaxBtn = document.getElementById('gateMaxBtn');
const motionAdvancedPanel = document.getElementById('motionAdvancedPanel');
const motionSimplePanel = document.getElementById('motionSimplePanel');
const motionModeSwitch = document.getElementById('motionModeSwitch');
const motionModeInput = document.getElementById('motionModeInput');
const motionDerived = document.getElementById('motionDerived');
const motionPreview = document.getElementById('motionPreview');
const motionPreviewBadge = document.getElementById('motionPreviewBadge');
const motionPreviewMsgs = document.getElementById('motionPreviewMsgs');
const motionPreviewNote = document.getElementById('motionPreviewNote');
const simpleSpeedOpen = document.getElementById('simpleSpeedOpen');
const simpleSpeedClose = document.getElementById('simpleSpeedClose');
const simpleOpenPct = document.getElementById('simpleOpenPct');
const simpleClosePct = document.getElementById('simpleClosePct');
const simpleOpenRaw = document.getElementById('simpleOpenRaw');
const simpleCloseRaw = document.getElementById('simpleCloseRaw');
const simpleSeparateClose = document.getElementById('simpleSeparateClose');
const simpleCloseField = document.getElementById('simpleCloseField');
const motionCharacterCards = document.getElementById('motionCharacterCards');
const motionCharacterInput = document.getElementById('motionCharacterInput');
const motionSimpleSummary = document.getElementById('motionSimpleSummary');
const motionOpenBtn = document.getElementById('motionOpenBtn');
const motionStopBtn = document.getElementById('motionStopBtn');
const motionCloseBtn = document.getElementById('motionCloseBtn');
const statusEls = {
  limitOpenStatus: document.getElementById('limitOpenStatus'),
  limitCloseStatus: document.getElementById('limitCloseStatus'),
  photocellStatus: document.getElementById('photocellStatus'),
  otaBanner: document.getElementById('otaEnabledBanner'),
  otaStatus: document.getElementById('otaStatus'),
  otaProgress: document.getElementById('otaProgress'),
  otaFwVersion: document.getElementById('otaFwVersion'),
  otaUptime: document.getElementById('otaUptime'),
  otaIp: document.getElementById('otaIp'),
  otaFreeSketch: document.getElementById('otaFreeSketch'),
  otaErrorLine: document.getElementById('otaErrorLine')
};

let originalConfig = null;
let dirty = false;
let pendingConfirm = null;
let ledStealth = false;
let statusIntervalStarted = false;
let statusInFlight = false;
let configCache = null;
let configLoadPromise = null;
let saveInFlight = false;
let queuedSave = false;
let suspendDirtyTracking = false;
const dirtyFields = new Set();
const clearableTextFields = new Set(['device.localBaseUrl']);
const secretFields = {
  'wifi.password': {
    flagPath: 'wifi.passwordSet',
    keptPlaceholder: 'Pozostaw puste, aby zachowac haslo Wi-Fi'
  },
  'wifi.apFallback.password': {
    flagPath: 'wifi.apFallback.passwordSet',
    keptPlaceholder: 'Pozostaw puste, aby zachowac haslo AP'
  },
  'mqtt.password': {
    flagPath: 'mqtt.passwordSet',
    keptPlaceholder: 'Pozostaw puste, aby zachowac haslo MQTT'
  },
  'ota.password': {
    flagPath: 'ota.passwordSet',
    keptPlaceholder: 'Pozostaw puste, aby zachowac haslo OTA'
  },
  'security.apiToken': {
    flagPath: 'security.tokenSet',
    keptPlaceholder: 'Pozostaw puste, aby zachowac token API'
  }
};

function getToken() {
  return localStorage.getItem(tokenKey) || '';
}

async function apiRequest(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const body = options.body || null;
  logger.debug('request', method, path, body);
  const result = await apiClient.request(path, {
    ...options,
    responseType: options.responseType || 'json'
  });
  logger.debug('response', method, path, result.res.status);
  return result;
}

function normalizePayload(obj) {
  const type = typeof obj;
  logger.debug('payload typeof', type);
  if (type === 'string') {
    const parsed = JSON.parse(obj);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid_payload_type');
    }
    return parsed;
  }
  if (obj === null || type !== 'object' || Array.isArray(obj)) {
    throw new Error('invalid_payload_type');
  }
  return obj;
}

async function postJson(path, obj) {
  const payload = normalizePayload(obj);
  logger.debug('postJson payload', path, payload);
  return apiRequest(path, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

function showToast(message) {
  toast.textContent = message;
  toast.className = 'toast show';
  setTimeout(() => toast.className = 'toast', 2400);
}

function redirectToPort(newPort) {
  const port = Number(newPort);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return;
  const protocol = window.location.protocol || 'http:';
  const hostname = window.location.hostname || window.location.host;
  const defaultPort = protocol === 'https:' ? 443 : 80;
  const suffix = port === defaultPort ? '' : `:${port}`;
  window.location.href = `${protocol}//${hostname}${suffix}/settings.html`;
}

function setLedStealthState(value) {
  ledStealth = value;
  if (!ledStealthBtn) return;
  ledStealthBtn.textContent = ledStealth ? 'Wylacz stealth' : 'Stealth mode';
}

function updateDirtyBarSpace() {
  if (!pageEl) return;
  if (!dirty || !dirtyBar || dirtyBar.classList.contains('hidden')) {
    pageEl.style.paddingBottom = '';
    return;
  }
  const height = dirtyBar.offsetHeight || 0;
  pageEl.style.paddingBottom = `${height + 24}px`;
}

function setDirty(value) {
  dirty = value;
  dirtyBar.classList.toggle('hidden', !dirty);
  if (dirty) {
    // Measure after layout so a wrapped mobile bar gets its real height.
    requestAnimationFrame(updateDirtyBarSpace);
  } else {
    updateDirtyBarSpace();
  }
}

window.addEventListener('resize', updateDirtyBarSpace);
if (typeof ResizeObserver !== 'undefined' && dirtyBar) {
  new ResizeObserver(updateDirtyBarSpace).observe(dirtyBar);
}

function markDirty(path) {
  if (suspendDirtyTracking) return;
  if (path) dirtyFields.add(path);
  setDirty(true);
}

const MOTION_SIMPLE = {
  soft: { label: 'Łagodny', rampPct: 12, brakePct: 12, force: 45, minPct: 20 },
  balanced: { label: 'Zrównoważony', rampPct: 9, brakePct: 9, force: 60, minPct: 25 },
  dynamic: { label: 'Dynamiczny', rampPct: 6, brakePct: 6, force: 75, minPct: 30 }
};

const MOTION_ERROR_PATHS = {
  'motion.mode_invalid': 'motion.mode',
  'motion.simple.speedPctOpen_out_of_range': 'motion.simple.speedPctOpen',
  'motion.simple.speedPctClose_out_of_range': 'motion.simple.speedPctClose',
  'motion.simple.character_invalid': 'motion.simple.character',
  'motion.maxSpeedOpen_out_of_range': 'motion.advanced.maxSpeedOpen',
  'motion.maxSpeedClose_out_of_range': 'motion.advanced.maxSpeedClose',
  'motion.maxSpeed_exceeds_drive_limit': 'motion.advanced.maxSpeedOpen',
  'motion.minSpeed_out_of_range': 'motion.advanced.minSpeed',
  'motion.rampOpen.mode_invalid': 'motion.advanced.rampOpen.mode',
  'motion.rampClose.mode_invalid': 'motion.advanced.rampClose.mode',
  'motion.rampOpen.value_invalid': 'motion.advanced.rampOpen.value',
  'motion.rampClose.value_invalid': 'motion.advanced.rampClose.value',
  'motion.ramp_too_short': 'motion.advanced.rampOpen.value',
  'motion.ramp_too_long': 'motion.advanced.rampOpen.value',
  'motion.ramp_time_out_of_range': 'motion.advanced.rampOpen.value',
  'motion.braking.start_distance_invalid': 'motion.advanced.braking.startDistanceOpen',
  'motion.braking.force_invalid': 'motion.advanced.braking.force',
  'motion.braking.mode_invalid': 'motion.advanced.braking.mode',
  'motion.braking.zone_too_short': 'motion.advanced.braking.startDistanceOpen',
  'motion.braking.zone_too_long': 'motion.advanced.braking.startDistanceClose',
  'motion.zones_sum_too_large': 'motion.advanced.braking.startDistanceOpen',
  'motion.zones_overlap': 'motion.advanced.braking.startDistanceOpen'
};

const MOTION_ERROR_TEXT = {
  'motion.mode_invalid': 'Wybierz tryb Prosty albo Techniczny.',
  'motion.simple.speedPctOpen_out_of_range': 'Zakres 10–100%.',
  'motion.simple.speedPctClose_out_of_range': 'Zakres 10–100%.',
  'motion.simple.character_invalid': 'Wybierz charakter ruchu.',
  'motion.maxSpeed_exceeds_drive_limit': 'Prędkość przekracza limit napędu.',
  'motion.minSpeed_out_of_range': 'Min speed musi być mniejsze od max speed.',
  'motion.ramp_too_short': 'Rampa krótsza niż 5 cm.',
  'motion.ramp_too_long': 'Rampa dłuższa niż 35% trasy.',
  'motion.ramp_time_out_of_range': 'Czas rampy poza 50–5000 ms.',
  'motion.braking.zone_too_short': 'Strefa zwalniania krótsza niż 5 cm.',
  'motion.braking.zone_too_long': 'Strefa zwalniania dłuższa niż 35% trasy.',
  'motion.zones_sum_too_large': 'Start + zwalnianie zajmują ponad 75% trasy.',
  'motion.zones_overlap': 'Strefy zachodzą na siebie.'
};

const MOTION_PREVIEW_MESSAGES = {
  brak_kalibracji_dystansu: 'Brak kalibracji dystansu bramy — nie można narysować faz.',
  rampa_dluzsza_niz_przejazd: 'Rampa dłuższa niż cały przejazd.',
  strefy_koliduja: 'Strefy startu i zwalniania zachodzą na siebie.',
  suma_stref_ponad_75_proc: 'Start + zwalnianie zajmują ponad 75% trasy.',
  brak_strefy_zwalniania: 'Brak strefy zwalniania.',
  brak_pomiaru_predkosci: 'Brak pomiaru prędkości — d_stop nie jest doliczane.',
  sila_ponizej_30_proc_jest_clampowana: 'Siła < 30% — firmware użyje 30% do drogi zatrzymania.',
  rampa_czasowa_bez_predkosci: 'Rampa czasowa — brak prędkości do przeliczenia na cm.'
};

let motionPreviewBaseBadge = '';
let motionPreviewBaseNote = '';

function motionInputValue(path, fallback) {
  const input = inputByPath.get(path);
  if (!input) return fallback;
  const value = readValue(input);
  return value === null || value === undefined ? fallback : value;
}

function motionModeValue() {
  return motionModeInput && motionModeInput.value === 'simple' ? 'simple' : 'custom';
}

function motionDriveLimit() {
  const type = String(motionInputValue('motor.driverType', originalConfig?.motor?.driverType || '') || '');
  const hover = Number(motionInputValue('hoverUart.maxSpeed', originalConfig?.hoverUart?.maxSpeed ?? 0));
  const pwm = Number(motionInputValue('motor.pwmMax', originalConfig?.motor?.pwmMax ?? 0));
  const limit = type === 'hover_uart' ? hover : pwm;
  return Number.isFinite(limit) && limit > 0 ? limit : 220;
}

function motionLeadFactor() {
  const type = String(motionInputValue('motor.driverType', originalConfig?.motor?.driverType || '') || '');
  return type === 'hover_uart' ? 1.5 : 1;
}

function motionDirty() {
  return Array.from(dirtyFields).some(path => path.startsWith('motion.'));
}

function syncCharacterButtons() {
  const current = motionCharacterInput ? motionCharacterInput.value : 'balanced';
  document.querySelectorAll('#motionCharacterCards [data-character]').forEach(btn => {
    const active = btn.dataset.character === current;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function updateSimpleReadout() {
  if (!simpleSpeedOpen || !simpleSpeedClose) return;
  const limit = motionDriveLimit();
  const pctOpen = Number(simpleSpeedOpen.value || 60);
  const separate = Boolean(simpleSeparateClose && simpleSeparateClose.checked);
  const pctClose = separate ? Number(simpleSpeedClose.value || pctOpen) : pctOpen;
  const raw = pct => Math.max(20, Math.min(limit, Math.round(limit * pct / 100)));
  const rawOpen = raw(pctOpen);
  const rawClose = raw(pctClose);
  if (simpleOpenPct) simpleOpenPct.textContent = `${pctOpen}%`;
  if (simpleClosePct) simpleClosePct.textContent = `${pctClose}%`;
  if (simpleOpenRaw) simpleOpenRaw.textContent = `${rawOpen} j.u.`;
  if (simpleCloseRaw) simpleCloseRaw.textContent = `${rawClose} j.u.`;
  if (simpleCloseField) simpleCloseField.classList.toggle('is-disabled', !separate);
  simpleSpeedClose.disabled = !separate;

  const character = motionCharacterInput ? motionCharacterInput.value : 'balanced';
  const c = MOTION_SIMPLE[character] || MOTION_SIMPLE.balanced;
  const lead = motionLeadFactor();
  const nominalPct = c.brakePct / (lead > 0 ? lead : 1);
  const maxDistance = Number(motionInputValue('gate.maxDistance', originalConfig?.gate?.maxDistance ?? 0));
  const distanceText = Number.isFinite(maxDistance) && maxDistance > 0 ? `${maxDistance.toFixed(2)} m` : 'brak D';
  if (motionSimpleSummary) {
    motionSimpleSummary.textContent =
      `Otwieranie ${pctOpen}% (${rawOpen} j.u.) • ` +
      (separate ? `zamykanie ${pctClose}% (${rawClose} j.u.)` : 'zamykanie jak otwieranie') +
      ` • limit ${limit} j.u. • ${distanceText}\n` +
      `${c.label}: rampa ${c.rampPct}% D, zwalnianie efektywnie ${c.brakePct}% D ` +
      `(nominalnie ${nominalPct.toFixed(1)}% D przy ${lead}×), siła ${c.force}%, min. prędkość ${c.minPct}%.`;
  }
}

function applyMotionModeUi(mode, options = {}) {
  const next = mode === 'simple' ? 'simple' : 'custom';
  if (motionModeInput && motionModeInput.value !== next) motionModeInput.value = next;
  if (motionModeSwitch) {
    motionModeSwitch.querySelectorAll('[data-motion-mode]').forEach(btn => {
      const active = btn.dataset.motionMode === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  motionSimplePanel?.classList.toggle('hidden', next !== 'simple');
  motionAdvancedPanel?.classList.toggle('hidden', next !== 'custom');
  updateSimpleReadout();
  if (options.focus) {
    const panel = next === 'simple' ? motionSimplePanel : motionAdvancedPanel;
    panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function displayMotionDerived(cfg) {
  if (!motionDerived) return;
  const effective = cfg?.motion?.effective;
  if (!effective) {
    motionDerived.textContent = 'Brak motion.effective — wymagany firmware 2D.';
    return;
  }
  const mode = cfg?.motion?.mode === 'simple' ? 'Prosty' : 'Techniczny';
  const braking = effective.braking || {};
  motionDerived.textContent =
    `Tryb: ${mode} • efektywnie max ${effective.maxSpeedOpen}/${effective.maxSpeedClose} j.u. • ` +
    `hamowanie od ${Math.round((Number(braking.startDistanceOpen) || 0) * 100)} cm ` +
    `(lead ${effective.leadFactor ?? 1}×, bez d_stop)`;
}

function phaseRowEls(key) {
  const row = document.querySelector(`[data-phase-dir="${key}"]`);
  if (!row) return null;
  return {
    row,
    track: row.querySelector('[data-phase-track]'),
    start: row.querySelector('[data-phase-seg="start"]'),
    ride: row.querySelector('[data-phase-seg="ride"]'),
    decel: row.querySelector('[data-phase-seg="decel"]'),
    overlap: row.querySelector('[data-phase-seg="overlap"]'),
    marker: row.querySelector('[data-phase-seg="marker"]'),
    summary: row.querySelector('[data-phase-summary]')
  };
}

function phasePct(value, D) {
  return Math.max(0, Math.min(100, (value / D) * 100));
}

function phaseCm(value) {
  return `${Math.round(value)} cm`;
}

function renderMotionPhaseRow(key, res, nominalCm) {
  const els = phaseRowEls(key);
  if (!els) return;
  if (!res || !res.segments) {
    if (els.summary) els.summary.textContent = '—';
    if (els.track) els.track.style.opacity = '0.35';
    return;
  }
  if (els.track) els.track.style.opacity = '1';
  const D = res.segments.D;
  const S = res.segments.S;
  const Z = res.segments.Z;
  const ride = res.segments.ride;
  const overlap = res.segments.overlap;
  const zNom = Number.isFinite(nominalCm) ? nominalCm : res.segments.zNom;
  const startVisible = Math.min(S, Math.max(0, D - Z));
  const ovVisible = Math.min(overlap, D);

  if (els.start) Object.assign(els.start.style, { left: '0%', width: `${phasePct(startVisible, D)}%` });
  if (els.ride) Object.assign(els.ride.style, { left: `${phasePct(startVisible, D)}%`, width: `${phasePct(ride, D)}%` });
  if (els.decel) Object.assign(els.decel.style, { right: '0%', width: `${phasePct(Z, D)}%` });
  if (els.overlap) {
    if (overlap > 0) {
      Object.assign(els.overlap.style, {
        left: `${phasePct(Math.max(0, D - Z), D)}%`,
        width: `${phasePct(ovVisible, D)}%`,
        display: 'block'
      });
    } else {
      els.overlap.style.display = 'none';
    }
  }
  if (els.marker) {
    if (zNom > 0 && zNom <= D) {
      Object.assign(els.marker.style, { left: `${phasePct(D - zNom, D)}%`, display: 'block' });
    } else {
      els.marker.style.display = 'none';
    }
  }
  const startPct = phasePct(S, D).toFixed(1);
  const ridePct = phasePct(ride, D).toFixed(1);
  const decelPct = phasePct(Z, D).toFixed(1);
  let summary = `start ${phaseCm(S)} (${startPct}%) • jazda ${phaseCm(ride)} (${ridePct}%) • zwalnianie ${phaseCm(Z)} (${decelPct}%)`;
  if (overlap > 0) summary += ` • kolizja ${phaseCm(overlap)}`;
  if (Math.abs(Z - zNom) > 0.5) summary += ` • nominalnie ${phaseCm(zNom)}`;
  if (els.summary) els.summary.textContent = summary;
  if (els.start) els.start.title = `Rozpędzanie: ${phaseCm(S)} (${startPct}%)`;
  if (els.ride) els.ride.title = `Jazda: ${phaseCm(ride)} (${ridePct}%)`;
  if (els.decel) els.decel.title = `Zwalnianie efektywne: ${phaseCm(Z)} (${decelPct}%)`;
  if (els.overlap && overlap > 0) els.overlap.title = `Kolizja stref: ${phaseCm(overlap)}`;
  if (els.track) els.track.classList.toggle('has-error', overlap > 0 || (res.errors && res.errors.length > 0));
}

function renderMotionPreviewMessages(items) {
  if (!motionPreviewMsgs) return;
  motionPreviewMsgs.replaceChildren();
  items.slice(0, 6).forEach(item => {
    const el = document.createElement('div');
    el.className = `msg ${item.type}`;
    el.textContent = item.text;
    motionPreviewMsgs.appendChild(el);
  });
}

function renderMotionPreviewFromConfig(cfg) {
  if (!motionPreview) return;
  const effective = cfg?.motion?.effective;
  const MP = window.MotionPhase;
  if (!MP || !effective) {
    motionPreview.hidden = true;
    motionPreviewBaseBadge = '';
    return;
  }
  motionPreview.hidden = false;
  const D = Number(cfg?.gate?.maxDistance ?? cfg?.gate?.totalDistance ?? 0) * 100;
  const advanced = cfg?.motion?.advanced || {};
  const mode = cfg?.motion?.mode === 'simple' ? 'simple' : 'custom';
  const lead = Number(effective.leadFactor) || motionLeadFactor();
  const items = [];
  const seen = new Set();
  let anyApprox = false;

  const dirs = [
    { key: 'open', ramp: effective.rampOpen, brake: effective.braking?.startDistanceOpen, nominal: advanced.braking?.startDistanceOpen },
    { key: 'close', ramp: effective.rampClose, brake: effective.braking?.startDistanceClose, nominal: advanced.braking?.startDistanceClose }
  ];

  dirs.forEach(dir => {
    const ramp = dir.ramp || {};
    const rampMode = ramp.mode === 'time' ? 'time' : 'distance';
    const S_cm = rampMode === 'distance' ? Number(ramp.value || 0) * 100 : 0;
    // effective.braking.* is already after leadFactor; pass leadFactor: 1.
    const Z_eff_cm = Number(dir.brake || 0) * 100;
    const nominal = Number(dir.nominal);
    const res = MP.phaseModel({
      D_cm: D,
      S_cm,
      Z_nom_cm: Z_eff_cm,
      leadFactor: 1,
      rampMode,
      rampTimeMs: rampMode === 'time' ? Number(ramp.value || 0) : 0,
      speedCmS: null,
      forcePct: Number(effective.braking?.force || 0)
    });
    anyApprox = anyApprox || res.approx;
    (res.errors || []).forEach(code => {
      if (!seen.has(code)) {
        seen.add(code);
        items.push({ type: 'error', text: MOTION_PREVIEW_MESSAGES[code] || code });
      }
    });
    if (rampMode === 'time' && !seen.has('rampa_czasowa_bez_predkosci')) {
      seen.add('rampa_czasowa_bez_predkosci');
      items.push({ type: 'warn', text: MOTION_PREVIEW_MESSAGES.rampa_czasowa_bez_predkosci });
    }
    renderMotionPhaseRow(dir.key, res, Number.isFinite(nominal) ? nominal * 100 : NaN);
  });

  if (Number(effective.braking?.force) < 30) {
    items.push({ type: 'warn', text: MOTION_PREVIEW_MESSAGES.sila_ponizej_30_proc_jest_clampowana });
  }
  items.push({
    type: 'info',
    text: `Profil z API (${mode === 'simple' ? 'Prosty' : 'Techniczny'}). Hamowanie już po ${lead}×; d_stop pominięte.`
  });
  if (anyApprox) {
    items.push({ type: 'info', text: 'Brak pomiaru prędkości — podgląd jest szacunkowy.' });
  }
  if (motionDirty()) {
    items.push({ type: 'info', text: 'Podgląd dotyczy ostatniego zapisu; zapisz, aby firmware przeliczył profil.' });
  }

  const modeLabel = mode === 'simple' ? 'Prosty' : 'Techniczny';
  motionPreviewBaseBadge = `${modeLabel} • profil z API${anyApprox ? ' • szacunkowo' : ''}`;
  if (motionPreviewBadge) {
    motionPreviewBadge.textContent = motionPreviewBaseBadge;
    motionPreviewBadge.className = `motion-preview-badge${anyApprox ? ' warn' : ''}`;
  }
  motionPreviewBaseNote = `Podgląd z motion.effective (API). Hamowanie efektywne = nominalne × ${lead} (dla hover) bez d_stop; czas przejazdu nieznany bez pomiaru.`;
  if (motionPreviewNote) motionPreviewNote.textContent = motionPreviewBaseNote;
  renderMotionPreviewMessages(items);
  markMotionPreviewDirty();
}

function markMotionPreviewDirty() {
  if (suspendDirtyTracking) return;
  if (!motionPreview || motionPreview.hidden || !motionPreviewBaseBadge) return;
  const isDirty = motionDirty();
  if (motionPreviewBadge) {
    const suffix = isDirty ? ' • zmiany niezapisane' : '';
    motionPreviewBadge.textContent = motionPreviewBaseBadge + suffix;
  }
  if (motionPreviewNote) {
    motionPreviewNote.textContent = isDirty
      ? 'Podgląd dotyczy ostatniego zapisu. Zapisz, aby zobaczyć nowy profil z API.'
      : motionPreviewBaseNote;
  }
}

function validateMotionLocal(cfg) {
  const motion = cfg?.motion || {};
  const mode = motion.mode || 'custom';
  if (mode !== 'simple' && mode !== 'custom') {
    setError('motion.mode', 'Wybierz tryb Prosty albo Techniczny.');
    return false;
  }
  if (mode !== 'simple') return true;
  const simple = motion.simple || {};
  let ok = true;
  const pOpen = Number(simple.speedPctOpen ?? 60);
  const pClose = Number(simple.speedPctClose ?? 60);
  if (!(pOpen >= 10 && pOpen <= 100)) {
    setError('motion.simple.speedPctOpen', 'Zakres 10–100%.');
    ok = false;
  }
  if (!(pClose >= 10 && pClose <= 100)) {
    setError('motion.simple.speedPctClose', 'Zakres 10–100%.');
    ok = false;
  }
  if (!MOTION_SIMPLE[simple.character || 'balanced']) {
    setError('motion.simple.character', 'Wybierz charakter ruchu.');
    ok = false;
  }
  return ok;
}

function handleSchemaError(err) {
  const details = Array.isArray(err?.data?.details) ? err.data.details : [];
  let hasMotion = false;
  let firstField = null;
  details.forEach(code => {
    const path = MOTION_ERROR_PATHS[code];
    if (path) {
      setError(path, MOTION_ERROR_TEXT[code] || code);
      hasMotion = true;
      if (!firstField) {
        const input = inputByPath.get(path);
        firstField = input ? input.closest('.field') : null;
      }
    }
  });
  if (hasMotion) {
    const section = document.getElementById('motion-profile');
    if (section) {
      section.classList.add('open');
      (firstField || section).scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
  showToast(details.length ? `Validation: ${details.join(', ')}` : 'Validation error');
}

function setStatusText(el, value) {
  if (!el) return;
  el.textContent = value;
}

function fmtUptime(ms) {
  if (typeof ms !== 'number' || ms < 0) return '-';
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

function setInputValue(path, value) {
  const input = inputByPath.get(path);
  if (!input) return;
  const nextValue = value ?? '';
  if (input.type === 'checkbox') {
    if (input.checked !== Boolean(value)) input.checked = Boolean(value);
    return;
  }
  if (`${input.value}` !== `${nextValue}`) input.value = nextValue;
}

function updateSensorStatus(data) {
  const inputs = data?.inputs || {};
  const limitOpenRaw = Boolean(inputs.limitOpenRaw);
  const limitCloseRaw = Boolean(inputs.limitCloseRaw);
  const limitOpen = Boolean(inputs.limitOpen);
  const limitClose = Boolean(inputs.limitClose);
  const limitsEnabled = Boolean(inputs.limitsEnabled);
  const limitOpenEnabled = Boolean(inputs.limitOpenEnabled);
  const limitCloseEnabled = Boolean(inputs.limitCloseEnabled);
  const photocellBlocked = Boolean(inputs.photocellBlocked);
  const photocellRaw = Boolean(inputs.photocellRaw);
  const photocellEnabled = Boolean(inputs.photocellEnabled);

  if (!limitsEnabled || !limitOpenEnabled) {
    setStatusText(statusEls.limitOpenStatus, 'inactive');
  } else {
    setStatusText(statusEls.limitOpenStatus, limitOpen ? 'ACTIVE' : (limitOpenRaw ? 'RAW' : 'inactive'));
  }
  if (!limitsEnabled || !limitCloseEnabled) {
    setStatusText(statusEls.limitCloseStatus, 'inactive');
  } else {
    setStatusText(statusEls.limitCloseStatus, limitClose ? 'ACTIVE' : (limitCloseRaw ? 'RAW' : 'inactive'));
  }
  if (!photocellEnabled) {
    setStatusText(statusEls.photocellStatus, 'inactive');
  } else {
    setStatusText(statusEls.photocellStatus, photocellBlocked ? 'BLOCKED' : (photocellRaw ? 'RAW' : 'CLEAR'));
  }

  const ota = data?.ota || {};
  const otaEnabled = Boolean(ota.enabled);
  const otaActive = Boolean(ota.active);
  const otaReady = Boolean(ota.ready);
  if (statusEls.otaBanner) {
    statusEls.otaBanner.style.display = otaEnabled ? 'block' : 'none';
  }
  let otaState = 'OFF';
  if (otaEnabled) otaState = otaReady ? 'ON' : 'INIT';
  if (otaActive) otaState = 'UPDATING';
  setStatusText(statusEls.otaStatus, otaState);
  const progress = typeof ota.progress === 'number' && ota.progress >= 0 ? `${ota.progress}%` : '-';
  setStatusText(statusEls.otaProgress, progress);
  const fw = data?.build || data?.version || data?.firmware || '-';
  setStatusText(statusEls.otaFwVersion, fw);
  setStatusText(statusEls.otaUptime, fmtUptime(data?.uptimeMs));
  const ip = data?.wifi?.ip || '';
  setStatusText(statusEls.otaIp, ip || '-');
  const freeSketch = typeof ota.freeSketchSpace === 'number' ? `${ota.freeSketchSpace}` : '-';
  setStatusText(statusEls.otaFreeSketch, freeSketch);
  if (statusEls.otaErrorLine) {
    const err = ota?.error || '';
    statusEls.otaErrorLine.textContent = err ? `OTA error: ${err}` : '';
  }
}

async function loadStatus() {
  if (document.hidden || statusInFlight) return;
  statusInFlight = true;
  try {
    const result = await apiRequest('/api/status', { requestKey: 'settings-status', timeoutMs: 2000, cache: 'no-store' });
    const data = result.data || (result.text ? JSON.parse(result.text) : {});
    updateSensorStatus(data);
  } catch {
    updateSensorStatus({});
  } finally {
    statusInFlight = false;
  }
}

function startStatusPollingOnce() {
  if (statusIntervalStarted) return;
  statusIntervalStarted = true;
  scheduler.every(loadStatus, 10000);
}

core.bindPageLifecycle({
  onHide() {
    apiClient.abort('settings-status', 'page_hidden');
    apiClient.abort('settings-config', 'page_hidden');
  },
  onShow() {
    loadStatus();
    if (!configCache) loadConfig();
  },
  onWake() {
    loadStatus();
  },
  onOnline() {
    loadStatus();
  }
});

async function runMotionTest(action) {
  try {
    await postJson('/api/motion/test', { action });
    showToast(`Test ${action} wydany`);
  } catch (err) {
    if (err && err.status === 401) {
      showToast('Brak uprawnien');
      return;
    }
    const backend = err && err.data && err.data.error ? err.data.error : '';
    showToast(backend ? `Test motion fail: ${backend}` : 'Test motion fail');
  }
}

function formatSegments(segments) {
  if (!Array.isArray(segments) || !segments.length) return '';
  return segments.map(seg => `${seg.start}:${seg.len}`).join(',');
}

function parseSegments(value) {
  const out = [];
  const text = (value || '').trim();
  if (!text) return out;
  const parts = text.split(',');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match = trimmed.split(':');
    if (match.length !== 2) return null;
    const start = parseInt(match[0], 10);
    const len = parseInt(match[1], 10);
    if (Number.isNaN(start) || Number.isNaN(len)) return null;
    out.push({ start, len });
  }
  return out;
}

function getByPath(obj, path) {
  return path.split('.').reduce((acc, key) => (acc ? acc[key] : undefined), obj);
}

function setByPath(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]]) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function deleteByPath(obj, path) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? cur[parts[i]] : undefined;
    if (!cur || typeof cur !== 'object') return;
  }
  if (cur && typeof cur === 'object') {
    delete cur[parts[parts.length - 1]];
  }
}

function readValue(input) {
  if (input.type === 'checkbox') return input.checked;
  const castType = input.dataset.type;
  if (input.value === '') return null;
  if (castType === 'int') {
    const n = parseInt(input.value, 10);
    return Number.isNaN(n) ? null : n;
  }
  if (castType === 'float') {
    const n = parseFloat(input.value);
    return Number.isNaN(n) ? null : n;
  }
  return input.value;
}

function syncSecretFieldHint(input, cfg) {
  const meta = secretFields[input.dataset.path];
  if (!meta) return;
  if (!input.dataset.defaultPlaceholder) {
    input.dataset.defaultPlaceholder = input.getAttribute('placeholder') || '';
  }
  const isSet = Boolean(getByPath(cfg, meta.flagPath));
  input.placeholder = isSet ? meta.keptPlaceholder : input.dataset.defaultPlaceholder;
}

function bindConfig(cfg) {
  suspendDirtyTracking = true;
  inputs.forEach(input => {
    const path = input.dataset.path;
    if (dirtyFields.has(path)) return;
    let val = getByPath(cfg, path);
    if ((val === undefined || val === null) && input.dataset.path === 'gate.maxDistance') {
      val = cfg?.gate?.totalDistance;
    }
    setInputValue(path, val);
    if (input.dataset.type === 'float') {
      if (typeof val === 'number' && Number.isFinite(val)) {
        rawFloatValues.set(input, val);
        const display = `${Math.round(val * 1000) / 1000}`;
        if (input.value !== display) input.value = display;
      } else {
        rawFloatValues.delete(input);
      }
    }
    syncSecretFieldHint(input, cfg);
  });
  if (ledSegmentsInput) {
    const nextSegments = formatSegments(cfg?.led?.segments);
    if (!dirtyFields.has('led.segments') && ledSegmentsInput.value !== nextSegments) ledSegmentsInput.value = nextSegments;
  }
  if (!cfg?.motion?.simple) {
    setInputValue('motion.simple.speedPctOpen', 60);
    setInputValue('motion.simple.speedPctClose', 60);
    setInputValue('motion.simple.separateClose', false);
    setInputValue('motion.simple.character', 'balanced');
  }
  if (motionCharacterInput && !MOTION_SIMPLE[motionCharacterInput.value]) {
    motionCharacterInput.value = 'balanced';
  }
  const mode = cfg?.motion?.mode === 'simple' ? 'simple' : 'custom';
  const hasEffective = Boolean(cfg?.motion?.effective);
  if (motionModeInput) motionModeInput.value = hasEffective ? mode : 'custom';
  syncCharacterButtons();
  if (motionModeSwitch) {
    const simpleButton = motionModeSwitch.querySelector('[data-motion-mode="simple"]');
    if (simpleButton) {
      simpleButton.disabled = !hasEffective;
      simpleButton.title = hasEffective ? '' : 'Wymagany firmware z motion.effective (2D)';
    }
  }
  applyMotionModeUi(hasEffective ? mode : 'custom');
  updateSimpleReadout();
  displayMotionDerived(cfg);
  renderMotionPreviewFromConfig(cfg);
  const tokenInput = document.getElementById('apiToken');
  if (tokenInput && tokenInput.value) {
    localStorage.setItem(tokenKey, tokenInput.value);
  }
  suspendDirtyTracking = false;
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function collectConfig() {
  const cfg = clone(originalConfig || {});
  inputs.forEach(input => {
    const path = input.dataset.path;
    const meta = secretFields[path];
    if (meta && input.value === '') {
      if (dirtyFields.has(path)) {
        setByPath(cfg, path, '');
      } else {
        deleteByPath(cfg, path);
      }
      return;
    }
    if (clearableTextFields.has(path) && input.value === '') {
      if (dirtyFields.has(path)) {
        setByPath(cfg, path, '');
      }
      return;
    }
    if (input.dataset.type === 'float' && rawFloatValues.has(input) && !dirtyFields.has(path)) {
      // Display is rounded for readability; keep the exact configured value
      // unless the user actually edited this field.
      setByPath(cfg, path, rawFloatValues.get(input));
      return;
    }
    const val = readValue(input);
    if (val === null) return;
    setByPath(cfg, path, val);
  });
  if (ledSegmentsInput) {
    const parsed = parseSegments(ledSegmentsInput.value);
    if (parsed && parsed.length) {
      if (!cfg.led) cfg.led = {};
      cfg.led.segments = parsed;
    } else if (parsed && cfg.led && cfg.led.segments) {
      delete cfg.led.segments;
    }
  }
  return cfg;
}

function setError(path, msg) {
  const field = inputByPath.get(path);
  if (!field) return;
  const wrapper = field.closest('.field');
  const msgEl = wrapper ? wrapper.querySelector('.error-msg') : null;
  if (wrapper) wrapper.classList.toggle('error', Boolean(msg));
  if (msgEl) msgEl.textContent = msg || '';
}

function clearErrors() {
  inputs.forEach(input => {
    const wrapper = input.closest('.field');
    const msgEl = wrapper ? wrapper.querySelector('.error-msg') : null;
    if (wrapper) wrapper.classList.remove('error');
    if (msgEl) msgEl.textContent = '';
  });
}

function validateLocal(cfg) {
  clearErrors();
  let ok = true;
  if (!validateMotionLocal(cfg)) ok = false;
  if (!cfg.wifi || !cfg.wifi.ssid) {
    setError('wifi.ssid', 'SSID nie moze byc puste');
    ok = false;
  }
  const pwmMin = cfg.motor?.pwmMin ?? 0;
  const pwmMax = cfg.motor?.pwmMax ?? 0;
  if (pwmMin < 0 || pwmMin > 255 || pwmMax < pwmMin || pwmMax > 255) {
    setError('motor.pwmMin', 'Zakres PWM jest nieprawidlowy');
    ok = false;
  }
  const maxDistance = cfg.gate?.maxDistance ?? cfg.gate?.totalDistance ?? 0;
  if (maxDistance <= 0 || maxDistance > 100) {
    setError('gate.maxDistance', 'Max dystans musi być większy od 0 i nie większy niż 100 m');
    ok = false;
  }
  const position = cfg.gate?.position;
  if (typeof position === 'number' && maxDistance > 0) {
    if (position < 0 || position > maxDistance) {
      showToast('Gate position poza zakresem maxDistance');
      ok = false;
    }
  }
  const startupHomingTimeoutMs = cfg.gate?.startupHomingTimeoutMs;
  if (startupHomingTimeoutMs !== undefined && (startupHomingTimeoutMs < 5000 || startupHomingTimeoutMs > 300000)) {
    setError('gate.startupHomingTimeoutMs', 'Timeout homingu 5000-300000 ms');
    ok = false;
  }
  const homingScalePercent = cfg.gate?.homingScalePercent;
  if (homingScalePercent !== undefined && (homingScalePercent < 5 || homingScalePercent > 100)) {
    setError('gate.homingScalePercent', 'Skala homingu 5-100%');
    ok = false;
  }
  const qos = cfg.mqtt?.qos ?? 0;
  if (qos < 0 || qos > 2) {
    setError('mqtt.qos', 'QoS musi byc 0-2');
    ok = false;
  }
  const brightness = cfg.led?.brightness ?? 0;
  if (brightness < 0 || brightness > 100) {
    setError('led.brightness', 'Jasnosc 0-100');
    ok = false;
  }
  const ledCount = cfg.led?.count ?? 0;
  if (ledCount < 0 || ledCount > 300) {
    setError('led.count', 'Liczba diod 0-300');
    ok = false;
  }
  const animSpeed = cfg.led?.animSpeed ?? 50;
  if (animSpeed < 1 || animSpeed > 100) {
    setError('led.animSpeed', 'Animacja 1-100');
    ok = false;
  }
  const nightBrightness = cfg.led?.nightMode?.brightness ?? 0;
  if (nightBrightness < 0 || nightBrightness > 100) {
    setError('led.nightMode.brightness', 'Jasnosc nocna 0-100');
    ok = false;
  }
  const webPort = cfg.device?.webPort ?? 80;
  if (webPort < 1 || webPort > 65535) {
    setError('device.webPort', 'Port WWW 1-65535');
    ok = false;
  }
  const rawLocalBaseUrl = typeof cfg.device?.localBaseUrl === 'string' ? cfg.device.localBaseUrl.trim() : '';
  if (rawLocalBaseUrl && !core.normalizeBaseUrl(rawLocalBaseUrl)) {
    setError('device.localBaseUrl', 'Uzyj http://host[:port] lub https://host');
    ok = false;
  }
  const segParsed = ledSegmentsInput ? parseSegments(ledSegmentsInput.value) : [];
  if (segParsed === null) {
    showToast('Segmenty LED: format start:len, start:len');
    ok = false;
  } else if (segParsed.length > 8) {
    showToast('Segmenty LED: max 8');
    ok = false;
  } else {
    for (const seg of segParsed) {
      if (seg.start < 0 || seg.len < 0) {
        showToast('Segmenty LED: start/len >= 0');
        ok = false;
        break;
      }
    }
  }

  const hover = cfg.hoverUart || {};
  if (hover.baud !== undefined && (hover.baud < 1200 || hover.baud > 1000000)) {
    showToast('Hover UART: baud 1200-1000000');
    ok = false;
  }
  if (hover.maxSpeed !== undefined && (hover.maxSpeed < 0 || hover.maxSpeed > 2000)) {
    showToast('Hover UART: maxSpeed 0-2000');
    ok = false;
  }
  if (hover.rampStep !== undefined && (hover.rampStep < 1 || hover.rampStep > 200)) {
    showToast('Hover UART: rampStep 1-200');
    ok = false;
  }

  const strapping = [0, 2, 4, 5, 12, 15];
  const pins = {
    pwm: cfg.gpio?.pwm,
    dir: cfg.gpio?.dir,
    en: cfg.gpio?.en,
    limitOpen: cfg.gpio?.limitOpen,
    limitClose: cfg.gpio?.limitClose,
    button: cfg.gpio?.button,
    stop: cfg.gpio?.stop,
    obstacle: cfg.gpio?.obstacle,
    hcs: cfg.gpio?.hcs,
    led: cfg.led?.pin ?? cfg.gpio?.led,
    hoverRx: cfg.hoverUart?.rx,
    hoverTx: cfg.hoverUart?.tx
  };
  const used = {};
  const conflicts = [];
  Object.entries(pins).forEach(([key, value]) => {
    if (value === null || value === undefined) return;
    if (value < 0) return;
    if (strapping.includes(value)) {
      showToast(`Uwaga: GPIO ${value} to pin strapping (${key})`);
    }
    if (used[value]) {
      conflicts.push(`${used[value]} i ${key} na GPIO ${value}`);
    } else {
      used[value] = key;
    }
  });
  if (conflicts.length) {
    showToast(`Konflikt GPIO: ${conflicts[0]}`);
  }

  return ok;
}

async function loadConfig() {
  if (configLoadPromise) return configLoadPromise;
  if (configCache && originalConfig) {
    bindConfig(configCache);
    return configCache;
  }

  configLoadPromise = (async () => {
  try {
    const result = await apiRequest('/api/config', { requestKey: 'settings-config', timeoutMs: 4000, cache: 'no-store' });
    const cfg = result.data || (result.text ? JSON.parse(result.text) : {});
    configCache = cfg;
    originalConfig = clone(cfg);
    bindConfig(cfg);
    core.applyConfigBaseUrl(cfg, { navigate: true });
    if (core.isRedirectingToPreferredBase()) return cfg;
    setLedStealthState(cfg && cfg.led && (cfg.led.mode === 'stealth' || cfg.led.defaultMode === 'stealth'));
    dirtyFields.clear();
    setDirty(false);
    return cfg;
  } catch (err) {
    if (err && err.status === 401) {
      showToast('Brak uprawnien. Podaj token API.');
      return null;
    }
    showToast('Nie mozna pobrac konfiguracji');
    return null;
  }
  })().finally(() => {
    configLoadPromise = null;
  });

  return configLoadPromise;
}

async function performSaveConfig() {
  const cfg = collectConfig();
  logger.debug('save typeof', typeof cfg);
  if (!validateLocal(cfg)) return;
  if (cfg.device && typeof cfg.device.localBaseUrl === 'string') {
    cfg.device.localBaseUrl = core.normalizeBaseUrl(cfg.device.localBaseUrl);
  }
  try {
    await postJson('/api/config/validate', cfg);
  } catch (err) {
    if (err && (err.message === 'invalid_payload_type' || err.name === 'SyntaxError')) {
      showToast('Validation error: payload');
      return;
    }
    if (err && err.status === 401) {
      showToast('Brak uprawnien');
      return;
    }
    if (err && err.data && err.data.status === 'invalid') {
      handleSchemaError(err);
      return;
    }
    const backend = err && err.data && err.data.error ? err.data.error : '';
    showToast(backend ? `Blad zapisu: ${backend}` : 'Blad zapisu');
    return;
  }

  try {
    const result = await postJson('/api/config', cfg);
    const rd = result && result.data;
    if (rd && rd.apply === 'restart' && rd.redirectPort) {
      showToast(`Zapisano, restart i zmiana na port ${rd.redirectPort}...`);
      setTimeout(() => redirectToPort(rd.redirectPort), 2500);
      return;
    }
    showToast('Zapisano');
    dirtyFields.clear();
    setDirty(false);
    // Force a fresh GET: POST /api/config does not return motion.effective and
    // the phase preview must come from the backend, not from the payload.
    configCache = null;
    core.applyConfigBaseUrl(cfg, { navigate: true });
    if (core.isRedirectingToPreferredBase()) return;
    await loadConfig();
  } catch (err) {
    if (err && (err.message === 'invalid_payload_type' || err.name === 'SyntaxError')) {
      showToast('Validation error: payload');
      return;
    }
    if (err && err.status === 401) {
      showToast('Brak uprawnien');
      return;
    }
    if (err && err.data && err.data.status === 'invalid') {
      handleSchemaError(err);
      return;
    }
    const backend = err && err.data && err.data.error ? err.data.error : '';
    showToast(backend ? `Blad zapisu: ${backend}` : 'Blad zapisu');
  }
}

async function saveConfig() {
  if (saveInFlight) {
    queuedSave = true;
    showToast('Zapis juz trwa, kolejkuje nastepny');
    return;
  }

  saveInFlight = true;
  try {
    do {
      queuedSave = false;
      await performSaveConfig();
    } while (queuedSave);
  } finally {
    saveInFlight = false;
  }
}

function openConfirm(message, onConfirm) {
  confirmText.textContent = message;
  confirmModal.classList.add('open');
  confirmModal.setAttribute('aria-hidden', 'false');
  pendingConfirm = onConfirm;
}

function closeConfirm() {
  confirmModal.classList.remove('open');
  confirmModal.setAttribute('aria-hidden', 'true');
  pendingConfirm = null;
}

async function exportConfig() {
  try {
    const source = (!dirty && configCache)
      ? { data: configCache, text: JSON.stringify(configCache, null, 2) }
      : await apiRequest('/api/config', { requestKey: 'settings-config-export', timeoutMs: 4000, responseType: 'text' });
    const text = source.text || JSON.stringify(source.data || {});
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.json';
    a.click();
    URL.revokeObjectURL(url);
  } catch {
    showToast('Eksport nieudany');
  }
}

async function importConfig(file) {
  try {
    const text = await file.text();
    const cfg = JSON.parse(text);
    await postJson('/api/config/validate', cfg);
    await postJson('/api/config', cfg);
    configCache = null;
    await loadConfig();
    showToast('Import OK');
  } catch {
    showToast('Import nieudany');
  }
}

function setupAccordion() {
  document.querySelectorAll('.accordion-header').forEach(header => {
    header.addEventListener('click', () => {
      const item = header.closest('.accordion-item');
      item.classList.toggle('open');
    });
  });
}

function revealSectionFromHash() {
  const hash = (window.location.hash || '').replace('#', '');
  if (!hash) return;
  const target = document.getElementById(hash);
  if (!target) return;
  const item = target.classList.contains('accordion-item') ? target : target.closest('.accordion-item');
  if (item) item.classList.add('open');
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setupListeners() {
  inputs.forEach(input => {
    const path = input.dataset.path;
    input.addEventListener('input', () => { markDirty(path); setError(path, ''); });
    input.addEventListener('change', () => { markDirty(path); setError(path, ''); });
  });
  if (ledSegmentsInput) {
    ledSegmentsInput.addEventListener('input', () => markDirty('led.segments'));
    ledSegmentsInput.addEventListener('change', () => markDirty('led.segments'));
  }

  if (motionModeSwitch) {
    motionModeSwitch.querySelectorAll('[data-motion-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        applyMotionModeUi(btn.dataset.motionMode, { focus: true });
        setError('motion.mode', '');
        markDirty('motion.mode');
        markMotionPreviewDirty();
      });
    });
  }

  if (motionCharacterCards) {
    motionCharacterCards.querySelectorAll('[data-character]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (motionCharacterInput) motionCharacterInput.value = btn.dataset.character;
        syncCharacterButtons();
        setError('motion.simple.character', '');
        markDirty('motion.simple.character');
        updateSimpleReadout();
        markMotionPreviewDirty();
      });
    });
  }

  if (simpleSeparateClose) {
    simpleSeparateClose.addEventListener('change', () => {
      updateSimpleReadout();
      markMotionPreviewDirty();
    });
  }

  const motionSection = document.getElementById('motion-profile');
  if (motionSection) {
    motionSection.addEventListener('input', () => {
      updateSimpleReadout();
      markMotionPreviewDirty();
    });
    motionSection.addEventListener('change', () => {
      updateSimpleReadout();
      markMotionPreviewDirty();
    });
  }

  if (motionOpenBtn) {
    motionOpenBtn.addEventListener('click', () => runMotionTest('open'));
  }
  if (motionStopBtn) {
    motionStopBtn.addEventListener('click', () => runMotionTest('stop'));
  }
  if (motionCloseBtn) {
    motionCloseBtn.addEventListener('click', () => runMotionTest('close'));
  }

  const apiTokenInput = document.getElementById('apiToken');
  if (apiTokenInput) {
    apiTokenInput.addEventListener('input', () => {
      localStorage.setItem(tokenKey, apiTokenInput.value);
    });
  }

  document.getElementById('saveBtn').addEventListener('click', saveConfig);
  document.getElementById('discardBtn').addEventListener('click', () => {
    dirtyFields.clear();
    bindConfig(originalConfig || {});
    setDirty(false);
  });

  document.getElementById('mqttTestBtn').addEventListener('click', async () => {
    try {
      const result = await apiRequest('/api/mqtt/test', { method: 'POST' });
      const data = result.data || {};
      if (data.ok) {
        const topic = data.topic || '';
        showToast(`MQTT OK -> ${topic}`);
        return;
      }
      const err = data.error || (data.state !== undefined ? `state ${data.state}` : 'unknown');
      showToast(`MQTT FAIL: ${err}`);
    } catch (err) {
      if (err && err.status === 401) {
        showToast('Brak uprawnien');
        return;
      }
      const backend = err && err.data && err.data.error ? err.data.error : '';
      showToast(backend ? `MQTT FAIL: ${backend}` : 'MQTT FAIL');
    }
  });

  if (ledTestBtn) {
    ledTestBtn.addEventListener('click', async () => {
      try {
        await apiRequest('/api/led/test', { method: 'POST' });
        showToast('Test LED uruchomiony');
      } catch (err) {
        if (err && err.status === 401) {
          showToast('Brak uprawnien');
          return;
        }
        showToast('Test LED nieudany');
      }
    });
  }

  if (ledStealthBtn) {
    ledStealthBtn.addEventListener('click', async () => {
      const next = !ledStealth;
      try {
        await postJson('/api/led', { mode: next ? 'stealth' : 'status' });
        setLedStealthState(next);
        showToast(next ? 'Stealth ON' : 'Stealth OFF');
      } catch (err) {
        if (err && err.status === 401) {
          showToast('Brak uprawnien');
          return;
        }
        const backend = err && err.data && err.data.error ? err.data.error : '';
        showToast(backend ? `Blad LED: ${backend}` : 'Blad LED');
      }
    });
  }

  if (gateZeroBtn) {
    gateZeroBtn.addEventListener('click', async () => {
      try {
        await postJson('/api/gate/calibrate', { set: 'zero' });
        showToast('Pozycja ustawiona na 0');
        configCache = null;
        await loadConfig();
      } catch (err) {
        if (err && err.status === 401) {
          showToast('Brak uprawnien');
          return;
        }
        const backend = err && err.data && err.data.error ? err.data.error : '';
        showToast(backend ? `Blad kalibracji: ${backend}` : 'Blad kalibracji');
      }
    });
  }

  if (gateMaxBtn) {
    gateMaxBtn.addEventListener('click', async () => {
      try {
        await postJson('/api/gate/calibrate', { set: 'max' });
        showToast('Pozycja ustawiona na MAX');
        configCache = null;
        await loadConfig();
      } catch (err) {
        if (err && err.status === 401) {
          showToast('Brak uprawnien');
          return;
        }
        const backend = err && err.data && err.data.error ? err.data.error : '';
        showToast(backend ? `Blad kalibracji: ${backend}` : 'Blad kalibracji');
      }
    });
  }

  document.getElementById('exportBtn').addEventListener('click', exportConfig);
  document.getElementById('importBtn').addEventListener('click', () => {
    document.getElementById('importFile').click();
  });
  document.getElementById('importFile').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) importConfig(file);
    e.target.value = '';
  });

  document.getElementById('rebootBtn').addEventListener('click', () => {
    openConfirm('Restartowac urzadzenie?', async () => {
      await apiRequest('/api/reboot', { method: 'POST' });
      showToast('Restart...');
    });
  });
  document.getElementById('factoryBtn').addEventListener('click', () => {
    openConfirm('Factory reset? Operacja nieodwracalna.', async () => {
      await apiRequest('/api/factory_reset', { method: 'POST' });
      showToast('Reset OK');
    });
  });

  // --- HTTP OTA upload przez przeglądarkę ---
  const otaUploadBtn  = document.getElementById('otaUploadBtn');
  const otaUploadFile = document.getElementById('otaUploadFile');
  const otaUploadFileName = document.getElementById('otaUploadFileName');
  const otaUploadProgress = document.getElementById('otaUploadProgress');
  const otaUploadBar    = document.getElementById('otaUploadBar');
  const otaUploadStatus = document.getElementById('otaUploadStatus');

  otaUploadBtn.addEventListener('click', () => otaUploadFile.click());

  otaUploadFile.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    otaUploadFileName.textContent = file.name;
    openConfirm(`Wgrać firmware: ${file.name} (${(file.size/1024).toFixed(1)} KB)?`, () => {
      uploadFirmware(file);
    });
    e.target.value = '';
  });

  async function uploadFirmware(file) {
    otaUploadProgress.style.display = 'block';
    otaUploadBar.style.width = '0%';
    otaUploadStatus.textContent = 'Przesyłanie...';
    otaUploadBtn.disabled = true;

    const formData = new FormData();
    formData.append('firmware', file, file.name);

    const xhr = new XMLHttpRequest();
    const token = getToken();

    xhr.upload.addEventListener('progress', (ev) => {
      if (ev.lengthComputable) {
        const pct = Math.round(ev.loaded / ev.total * 100);
        otaUploadBar.style.width = pct + '%';
        otaUploadStatus.textContent = `Przesyłanie: ${pct}% (${(ev.loaded/1024).toFixed(0)} / ${(ev.total/1024).toFixed(0)} KB)`;
      }
    });

    xhr.addEventListener('load', () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch {}
      const ok = xhr.status >= 200 && xhr.status < 300 && body?.ok === true;
      if (ok) {
        otaUploadBar.style.width = '100%';
        otaUploadBar.style.background = '#4caf50';
        otaUploadStatus.textContent = 'Wgrano pomyślnie! Urządzenie restartuje się...';
        showToast('Firmware wgrane — restart urządzenia');
      } else {
        otaUploadBar.style.background = '#f44336';
        let errMsg = body?.error || body?.status || xhr.responseText || `HTTP ${xhr.status}`;
        if (xhr.status === 401) errMsg = 'Brak uprawnien';
        if (xhr.status === 423 && body?.error === 'ota_disabled') errMsg = 'OTA wylaczone';
        otaUploadStatus.textContent = `Błąd: ${errMsg}`;
        showToast('Błąd wgrywania firmware');
        otaUploadBtn.disabled = false;
      }
    });

    xhr.addEventListener('error', () => {
      otaUploadBar.style.background = '#f44336';
      otaUploadStatus.textContent = 'Błąd sieci — sprawdź połączenie';
      showToast('Błąd sieci');
      otaUploadBtn.disabled = false;
    });

    xhr.open('POST', core.resolveApiUrl('/api/ota/upload'));
    if (token) xhr.setRequestHeader('X-Api-Key', token);
    xhr.send(formData);
  }

  confirmYes.addEventListener('click', async () => {
    if (pendingConfirm) await pendingConfirm();
    closeConfirm();
  });
  confirmNo.addEventListener('click', closeConfirm);
}

window.addEventListener('load', async () => {
  await core.ensurePreferredBaseUrlLoaded({ navigate: true, tokenKey });
  if (core.isRedirectingToPreferredBase()) return;
  setupAccordion();
  window.addEventListener('hashchange', revealSectionFromHash);
  setupListeners();
  loadConfig();
  loadStatus();
  startStatusPollingOnce();
  revealSectionFromHash();
});

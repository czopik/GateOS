'use strict';
const { deriveLegacyProfile } = require('../../data/motion-phase.js');

let failed = 0;
function ok(name, cond, detail) {
  if (!cond) { failed += 1; console.log('FAIL', name, detail || ''); }
  else console.log('ok  ', name);
}
function near(a, b, eps = 1e-6) { return Math.abs(a - b) <= eps; }

const p = deriveLegacyProfile({
  D_cm: 440,
  speedOpen: 'fast', speedClose: 'fast',
  accelSmoothness: 'soft', decelSmoothness: 'normal',
  slowdownDistance: 'close', brakingFeel: 'normal',
  maxSpeedOpen: 215, maxSpeedClose: 235,
});
ok('speed open capped by fallback 215', p.maxSpeedOpen === 215, p.maxSpeedOpen);
ok('speed close capped by fallback 235', p.maxSpeedClose === 235, p.maxSpeedClose);
ok('minSpeed normal = 60', p.minSpeed === 60, p.minSpeed);
ok('rampOpen soft = 20% D = 0.88 m', near(p.rampOpen.value, 0.88), p.rampOpen.value);
ok('rampOpen distance', p.rampOpen.mode === 'distance', p.rampOpen.mode);
ok('rampClose normal = 12% D = 0.528 m', near(p.rampClose.value, 0.528), p.rampClose.value);
ok('brake start close = 5% D = 0.22 m', near(p.braking.startDistanceOpen, 0.22), p.braking.startDistanceOpen);
ok('brake force normal 55 active', p.braking.force === 55 && p.braking.mode === 'active', p.braking.mode);

const q = deriveLegacyProfile({
  D_cm: 440, speedOpen: 'slow', speedClose: 'normal',
  accelSmoothness: 'dynamic', decelSmoothness: 'soft',
  slowdownDistance: 'early', brakingFeel: 'strong',
  maxSpeedOpen: 215, maxSpeedClose: 235,
});
ok('rampOpen dynamic = time 420ms', q.rampOpen.mode === 'time' && near(q.rampOpen.value, 420), q.rampOpen.value);
ok('rampClose soft = 20% D', near(q.rampClose.value, 0.88), q.rampClose.value);
ok('brake early = 20% D', near(q.braking.startDistanceOpen, 0.88), q.braking.startDistanceOpen);
ok('brake force from slowdownDistance = 55 active', q.braking.force === 55 && q.braking.mode === 'active', q.braking.mode);
ok('minSpeed strong = 80', q.minSpeed === 80, q.minSpeed);

const r = deriveLegacyProfile({
  D_cm: 440, speedOpen: 'slow', speedClose: 'slow',
  accelSmoothness: 'normal', decelSmoothness: 'normal',
  slowdownDistance: 'normal', brakingFeel: 'strong',
  maxSpeedOpen: 50, maxSpeedClose: 50,
});
ok('minSpeed clamp < maxSpeed', r.minSpeed === 40, r.minSpeed);

const s = deriveLegacyProfile({
  D_cm: 0, speedOpen: 'normal', speedClose: 'normal',
  accelSmoothness: 'soft', decelSmoothness: 'normal',
  slowdownDistance: 'normal', brakingFeel: 'normal',
  maxSpeedOpen: 215, maxSpeedClose: 235,
});
ok('D=0 fallback 12m ramp', near(s.rampOpen.value, 2.4), s.rampOpen.value);

console.log('failed:', failed);
process.exitCode = failed ? 1 : 0;

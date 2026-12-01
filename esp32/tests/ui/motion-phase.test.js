'use strict';
const { phaseModel } = require('../../data/motion-phase.js');

const cases = [
  { name: 'normal 25/44 (lead 1)', in: { D_cm: 440, S_cm: 25, Z_nom_cm: 44, forcePct: 55, leadFactor: 1 },
    expect: { ok: true, ride: 371, pct: { start: 5.68, decel: 10.0, ride: 84.32 }, errors: [] } },
  { name: 'dokladnie 100% (S+Z=D)', in: { D_cm: 440, S_cm: 250, Z_nom_cm: 190, leadFactor: 1 },
    expect: { ok: false, ride: 0, errors: ['suma_stref_ponad_75_proc'], warnings: ['brak_fazy_jazdy'] } },
  { name: 'kolizja 250/250', in: { D_cm: 440, S_cm: 250, Z_nom_cm: 250, leadFactor: 1 },
    expect: { ok: false, overlap: 60, ride: 0, errors: ['strefy_koliduja', 'suma_stref_ponad_75_proc'] } },
  { name: 'rampa > D (500)', in: { D_cm: 440, S_cm: 500, Z_nom_cm: 44, leadFactor: 1 },
    expect: { ok: false, S: 440, errors: ['rampa_dluzsza_niz_przejazd', 'strefy_koliduja', 'suma_stref_ponad_75_proc'] } },
  { name: 'Z=0', in: { D_cm: 440, S_cm: 25, Z_nom_cm: 0, leadFactor: 1 },
    expect: { ok: true, Z: 0, warnings: ['brak_strefy_zwalniania'] } },
  { name: 'Z=0 z predkoscia (parity z fw)', in: { D_cm: 440, S_cm: 25, Z_nom_cm: 0, speedCmS: 100, leadFactor: 1 },
    expect: { ok: true, Z: 0, warnings: ['brak_strefy_zwalniania'] } },
  { name: 'D=0 (brak kalibracji)', in: { D_cm: 0, S_cm: 25, Z_nom_cm: 44, leadFactor: 1 },
    expect: { ok: false, errors: ['brak_kalibracji_dystansu'], segments: null } },
  { name: 'hover v=40cm/s F=55', in: { D_cm: 440, S_cm: 40, Z_nom_cm: 30, speedCmS: 40, forcePct: 55 },
    expect: { ok: true, Z: 45, approx: false } },
  { name: 'hover v=80cm/s F=55', in: { D_cm: 440, S_cm: 40, Z_nom_cm: 30, speedCmS: 80, forcePct: 55 },
    expect: { ok: true, warnings: ['dstop_wydluza_hamowanie'] } },
  { name: 'force 10%', in: { D_cm: 440, S_cm: 40, Z_nom_cm: 30, speedCmS: 40, forcePct: 10 },
    expect: { ok: true, warnings: ['sila_ponizej_30_proc_jest_clampowana'] } },
  { name: 'speed NaN', in: { D_cm: 440, S_cm: 40, Z_nom_cm: 30, speedCmS: NaN },
    expect: { ok: true, approx: true, warnings: ['brak_pomiaru_predkosci'] } },
  { name: 'leadFactor NaN', in: { D_cm: 440, S_cm: 40, Z_nom_cm: 30, leadFactor: NaN, speedCmS: 40 },
    expect: { ok: true, Z: 45 } },
  { name: 'rampa czasowa bez v', in: { D_cm: 440, S_cm: 0, Z_nom_cm: 44, rampMode: 'time', rampTimeMs: 420 },
    expect: { ok: true, S: 0, warnings: ['rampa_czasowa_bez_predkosci'] } },
  { name: 'rampa czasowa v=50 t=420ms', in: { D_cm: 440, S_cm: 0, Z_nom_cm: 44, rampMode: 'time', rampTimeMs: 420, speedCmS: 50 },
    expect: { ok: true, S: 21 } },
  { name: 'Znom > D', in: { D_cm: 440, S_cm: 25, Z_nom_cm: 500 },
    expect: { ok: false, Z: 440, errors: ['zwalnianie_dluzsze_niz_przejazd', 'strefy_koliduja', 'suma_stref_ponad_75_proc'] } },
];

let failed = 0;
const rows = [];
for (const c of cases) {
  const r = phaseModel(c.in);
  const e = c.expect;
  const problems = [];
  if (e.ok !== undefined && r.ok !== e.ok) problems.push(`ok ${r.ok} != ${e.ok}`);
  if (e.ride !== undefined && r.segments && Math.abs(r.segments.ride - e.ride) > 0.6) problems.push(`ride ${r.segments.ride} != ${e.ride}`);
  if (e.S !== undefined && r.segments && Math.abs(r.segments.S - e.S) > 0.6) problems.push(`S ${r.segments.S} != ${e.S}`);
  if (e.Z !== undefined && r.segments && Math.abs(r.segments.Z - e.Z) > 0.6) problems.push(`Z ${r.segments.Z} != ${e.Z}`);
  if (e.overlap !== undefined && r.segments && Math.abs(r.segments.overlap - e.overlap) > 0.6) problems.push(`overlap ${r.segments.overlap} != ${e.overlap}`);
  if (e.approx !== undefined && r.approx !== e.approx) problems.push(`approx ${r.approx} != ${e.approx}`);
  if (r.percents && e.pct) {
    for (const k of ['start', 'decel', 'ride']) {
      if (e.pct[k] !== undefined && Math.abs(r.percents[k] - e.pct[k]) > 0.05) {
        problems.push(`${k}Pct ${r.percents[k].toFixed(2)} != ${e.pct[k]}`);
      }
    }
  }
  if (e.segments === null && r.segments !== null) problems.push('segments should be null');
  for (const code of (e.errors || [])) if (!r.errors.includes(code)) problems.push(`missing error ${code}`);
  for (const code of (e.warnings || [])) if (!r.warnings.includes(code)) problems.push(`missing warning ${code}`);
  if (problems.length) failed += 1;
  rows.push({
    case: c.name,
    ok: r.ok,
    segments: r.segments ? {
      S: round(r.segments.S), Z: round(r.segments.Z), ride: round(r.segments.ride),
      overlap: round(r.segments.overlap), dStop: round(r.segments.dStop),
    } : null,
    percents: r.percents ? {
      start: round(r.percents.start, 1), ride: round(r.percents.ride, 1), decel: round(r.percents.decel, 1),
    } : null,
    errors: r.errors.join(','),
    warnings: r.warnings.join(','),
    approx: r.approx,
    problems: problems.join('; '),
  });
}

function round(v, d = 1) { const p = 10 ** d; return Math.round(v * p) / p; }

const fs = require('fs');
fs.writeFileSync(__dirname + '/phase_out.json', JSON.stringify({ failed, rows }, null, 2), 'utf8');
console.log('failed:', failed);
for (const x of rows) {
  if (x.problems) console.log('FAIL', x.case, '::', x.problems);
}
console.log('rows:', rows.length);
process.exitCode = failed ? 1 : 0;

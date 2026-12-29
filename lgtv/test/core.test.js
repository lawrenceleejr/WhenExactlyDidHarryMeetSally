// Run: TZ=America/New_York node --test lgtv/test/*.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../js/core.js');

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const local = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime() + s * 1000;

test('runs in a US time zone so local-midnight tests mean something', () => {
  assert.strictEqual(process.env.TZ, 'America/New_York');
});

const anchor = 86 * 60 + 13.4;    // 1:26:13.4
const duration = 96 * 60;

test('position is the anchor at the target and 0 at movie start', () => {
  const t = local(2027, 1, 1);
  const s = { target: t, anchor };
  close(C.position(s, t), anchor);
  close(C.position(s, t - 10000), anchor - 10);
  close(C.position(s, C.movieStart(s)), 0);
  assert.strictEqual(C.movieStart(s), local(2026, 12, 31, 22, 33, 46.6));
});

test('resuming at any time lands the anchor exactly on the target', () => {
  const t = local(2027, 1, 1);
  const s = { target: t, anchor };
  for (const resume of [local(2026, 12, 31, 22, 40), local(2026, 12, 31, 23, 59, 59.9)]) {
    close(C.position(s, resume) + (t - resume) / 1000, anchor);
  }
});

test('phases', () => {
  const s = { target: local(2027, 1, 1), anchor };
  const before = C.phase(s, C.movieStart(s) - 5000, duration);
  assert.strictEqual(before.kind, 'before'); close(before.wait, 5);
  assert.deepStrictEqual(C.phase(s, s.target, duration), { kind: 'during', position: anchor });
  assert.strictEqual(C.phase(s, C.movieStart(s) + duration * 1000, duration).kind, 'after');
});

test('next midnight: NYE evening → Jan 1; just after midnight keeps it; later rolls over', () => {
  assert.strictEqual(C.nextMidnight(local(2026, 12, 31, 22), anchor, duration), local(2027, 1, 1));
  assert.strictEqual(C.nextMidnight(local(2027, 1, 1, 0, 5), anchor, duration), local(2027, 1, 1));
  assert.strictEqual(C.nextMidnight(local(2027, 1, 1, 0, 30), anchor, duration), local(2027, 1, 2));
});

test('next occurrence for rehearsals', () => {
  const nine = 21 * 3600;
  assert.strictEqual(C.nextOccurrence(nine, local(2026, 12, 10, 19), anchor, duration), local(2026, 12, 10, 21));
  assert.strictEqual(C.nextOccurrence(nine, local(2026, 12, 10, 21, 5), anchor, duration), local(2026, 12, 10, 21));
  assert.strictEqual(C.nextOccurrence(nine, local(2026, 12, 10, 22), anchor, duration), local(2026, 12, 11, 21));
});

test('drift correction', () => {
  assert.deepStrictEqual(C.correction(0.02), { kind: 'none' });
  assert.deepStrictEqual(C.correction(0.2), { kind: 'nudge', rate: 0.95 });
  assert.deepStrictEqual(C.correction(-0.2), { kind: 'nudge', rate: 1.05 });
  assert.deepStrictEqual(C.correction(2), { kind: 'jump' });
  assert.deepStrictEqual(C.correction(-30), { kind: 'jump' });
});

test('timecode parse/format', () => {
  close(C.parseTimecode('1:26:13.42'), 5173.42);
  close(C.parseTimecode('26:13'), 1573);
  close(C.parseTimecode(' 42.5 '), 42.5);
  for (const bad of ['1:60:00', '1.5:00', 'abc', '1::2', '-3', '1:2:3:4', '']) assert.strictEqual(C.parseTimecode(bad), null, bad);
  assert.strictEqual(C.formatTimecode(5173.42, 2), '1:26:13.42');
  assert.strictEqual(C.formatTimecode(73), '1:13.0');
  assert.strictEqual(C.formatTimecode(59.96), '1:00.0');
  assert.strictEqual(C.formatTimecode(3599.99, 0), '1:00:00');
  for (const v of [0, 1.25, 59.75, 61.5, 3600, 5173.42]) close(C.parseTimecode(C.formatTimecode(v, 2)), v, 0.005);
});

test('time of day parse', () => {
  assert.strictEqual(C.parseTimeOfDay('21:00'), 21 * 3600);
  assert.strictEqual(C.parseTimeOfDay('00:00:30'), 30);
  assert.strictEqual(C.parseTimeOfDay('24:00'), null);
  assert.strictEqual(C.parseTimeOfDay('7'), null);
});

test('time sources parse real response shapes', () => {
  const [akamai, cf] = C.TIME_SOURCES;
  assert.deepStrictEqual(akamai.parse('1796361517.620'), { ms: 1796361517620, resolution: 1 });
  assert.deepStrictEqual(akamai.parse('1796361517.000\n'), { ms: 1796361517000, resolution: 1000 });
  assert.strictEqual(akamai.parse('<html>'), null);
  const trace = 'fl=658f115\nh=cloudflare.com\nts=1796361506.123\nvisit_scheme=https\n';
  assert.deepStrictEqual(cf.parse(trace), { ms: 1796361506123, resolution: 1 });
  assert.deepStrictEqual(cf.parse('fl=1\nts=1796361506.000\n'), { ms: 1796361506000, resolution: 1000 });
  assert.strictEqual(cf.parse('fl=1\nh=x\n'), null);
});

test('clock sample math, best pick, and when to apply', () => {
  // Local clock 300 ms behind; 40 ms each way; ms-resolution server.
  const trueT0 = 1798761600000;
  const t0 = trueT0 - 300, server = trueT0 + 40, t1 = t0 + 80;
  const s = C.clockSample(t0, t1, server, 1);
  close(s.offset, 300.5, 1e-9);
  assert.strictEqual(s.rtt, 80);
  close(s.uncertainty, 40.5);
  assert.ok(C.shouldApply(s));
  // Whole-second server: the estimate (760 ms) isn't > 2 × its ±540 ms uncertainty, so correcting
  // could make things worse (it would leave 460 ms of error vs. 300 ms now). Leave the clock alone.
  const coarse = C.clockSample(t0, t1, Math.floor(server / 1000) * 1000, 1000);
  close(coarse.offset, 760); close(coarse.uncertainty, 540);
  assert.ok(!C.shouldApply(coarse));
  // A big error is corrected even from a coarse source.
  assert.ok(C.shouldApply(C.clockSample(t0 - 5000, t1 - 5000, Math.floor(server / 1000) * 1000, 1000)));
  assert.deepStrictEqual(C.bestSample([coarse, s, { offset: 9, rtt: -1, uncertainty: 0 }, null]), s);
  assert.strictEqual(C.bestSample([]), null);
});

function fakeStorage() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

test('settings: anchor default, set, reset', () => {
  const st = new C.Settings(fakeStorage());
  assert.ok(st.anchorIsDefault());
  close(st.anchor(), C.parseTimecode(C.DEFAULT_ANCHOR));
  st.setAnchor(123.4);
  assert.ok(!st.anchorIsDefault());
  close(st.anchor(), 123.4);
  st.resetAnchor();
  assert.ok(st.anchorIsDefault());
});

test('settings: test target expires one full loop after its countdown, back to the nearest midnight', () => {
  const st = new C.Settings(fakeStorage());
  st.setAnchor(5000);
  const dur = 5760;
  const now = local(2026, 12, 20, 20);
  st.setCustomTarget(now + 180000);
  const a = st.schedule(now, dur);
  assert.strictEqual(a.target, now + 180000);
  assert.ok(a.custom);
  assert.ok(st.schedule(now + (180 + dur - 1) * 1000, dur).custom, 'still the test target just before a full loop');
  const b = st.schedule(now + (180 + dur + 1) * 1000, dur);
  assert.strictEqual(st.customTarget(), null);
  assert.strictEqual(b.target, local(2026, 12, 21));
  assert.ok(!b.custom);
});

test('settings: manual clock adjustment', () => {
  const st = new C.Settings(fakeStorage());
  assert.strictEqual(st.clockAdjustMs(), 0);
  st.setClockAdjustMs(2000.4);
  assert.strictEqual(st.clockAdjustMs(), 2000);
  st.setClockAdjustMs(-1000);
  assert.strictEqual(st.clockAdjustMs(), -1000);
  st.setClockAdjustMs(0);
  assert.strictEqual(st.storage.getItem('midnight.clockAdjustMs'), null, 'zero clears it');
});

test('settings remember learned TV behaviour', () => {
  const st = new C.Settings(fakeStorage());
  assert.strictEqual(st.playLatencyMs(), 0);
  assert.strictEqual(st.rateWorks(), null);
  st.setPlayLatencyMs(183.6); st.setRateWorks(false);
  assert.strictEqual(st.playLatencyMs(), 184);
  assert.strictEqual(st.rateWorks(), false);
  st.setRateWorks(true); assert.strictEqual(st.rateWorks(), true);
  st.setRateWorks(null); assert.strictEqual(st.rateWorks(), null, 'null = test it again');
  assert.strictEqual(st.keyGap(), 0);
  st.setKeyGap(9.876); assert.strictEqual(st.keyGap(), 9.88);
});

// ── Repeat mode ────────────────────────────────────────────────────────────

test('loop position: the repeat playing at the target shows the anchor exactly then', () => {
  const dur = 5741.5;
  const s = { target: local(2027, 1, 1), anchor };
  close(C.loopPosition(s, s.target, dur), anchor);
  // Any whole number of repeats earlier or later lands on the same frame.
  for (const k of [-5, -1, 1, 3]) close(C.loopPosition(s, s.target + k * dur * 1000, dur), anchor, 1e-6);
  // Always within [0, duration), including hours before the first "start".
  for (const h of [6, 10, 14, 20, 23.9]) {
    const p = C.loopPosition(s, local(2026, 12, 31) + h * 3600e3, dur);
    assert.ok(p >= 0 && p < dur, `${p}`);
  }
  // Continuous: one second later is one second further (mod the loop).
  const t = local(2026, 12, 31, 21, 13, 7.25);
  close(C.loopDiff(C.loopPosition(s, t + 1000, dur), C.loopPosition(s, t, dur), dur), 1, 1e-6);
});

test('loopDiff takes the short way round the loop', () => {
  assert.strictEqual(C.loopDiff(5, 3, 100), 2);
  assert.strictEqual(C.loopDiff(1, 99, 100), 2);     // just wrapped: 2 s ahead, not 98 behind
  assert.strictEqual(C.loopDiff(99, 1, 100), -2);
  assert.strictEqual(C.loopDiff(3, 5, 100), -2);
});

test('nearest midnight: the one just passed until noon, then the next', () => {
  assert.strictEqual(C.nearestMidnight(local(2026, 12, 31, 20)), local(2027, 1, 1));
  assert.strictEqual(C.nearestMidnight(local(2026, 12, 31, 12)), local(2027, 1, 1));
  assert.strictEqual(C.nearestMidnight(local(2027, 1, 1, 0, 30)), local(2027, 1, 1));
  assert.strictEqual(C.nearestMidnight(local(2027, 1, 1, 11, 59)), local(2027, 1, 1));
  assert.strictEqual(C.nearestMidnight(local(2026, 12, 31, 9)), local(2026, 12, 31));
});

// ── Drift guard ────────────────────────────────────────────────────────────

// ── Drift controller ──────────────────────────────────────────────────────

test('controller: speed is proportional to drift, capped, in 0.5 % steps', () => {
  assert.strictEqual(C.controlRate(0.01), 1);          // inside the deadband
  assert.strictEqual(C.controlRate(-0.2), 1.02);       // behind → faster
  assert.strictEqual(C.controlRate(0.2), 0.98);        // ahead → slower
  assert.strictEqual(C.controlRate(-0.07), 1.005);
  assert.strictEqual(C.controlRate(-5), 1.04);         // capped
  assert.strictEqual(C.controlRate(5), 0.96);
});

test('controller: ignores readings while settling, then uses the median of 5', () => {
  const g = new C.DriftGuard(true);
  g.restart(0);
  assert.strictEqual(g.update(-5, 1000).kind, 'hold');
  const first = g.update(0.0, 3000);
  assert.strictEqual(first.startError, 0);
  for (let t = 4000; t < 8000; t += 1000) g.update(0.0, t);
  assert.strictEqual(g.update(9, 8000).kind, 'ok');    // one wild reading changes nothing
});

/** Closed loop: a player whose drift moves by (rate − 1)·dt if speed works, plus clock skew. */
function simulate({ rateHonoured, startDrift, skewPerS = 0, seconds = 300, rateWorks = null }) {
  const g = new C.DriftGuard(rateWorks);
  g.restart(0);
  let drift = startDrift, rate = 1, resyncs = 0, rateChanges = 0, maxRate = 1, minRate = 1;
  const trace = [];
  for (let t = 1000; t <= seconds * 1000; t += 1000) {
    drift += ((rateHonoured ? rate : 1) - 1) * 1 - skewPerS;
    const a = g.update(drift, t);
    if (a.kind === 'rate') { rate = a.rate; rateChanges++; maxRate = Math.max(maxRate, rate); minRate = Math.min(minRate, rate); }
    if (a.kind === 'resync') { resyncs++; drift = 0; g.restart(t); rate = 1; }
    trace.push(drift);
  }
  return { g, drift, resyncs, rateChanges, maxRate, minRate, trace };
}

test('controller: with working speed control it locks on and stays locked — no seeks', () => {
  const r = simulate({ rateHonoured: true, startDrift: -0.6, skewPerS: 0.002, seconds: 600 });
  assert.strictEqual(r.g.rateWorks, true);
  assert.strictEqual(r.resyncs, 0);
  const late = r.trace.slice(120);
  assert.ok(late.every(d => Math.abs(d) < 0.05), `max late drift ${Math.max(...late.map(Math.abs)).toFixed(3)}`);
  assert.ok(r.maxRate <= 1.04 && r.minRate >= 0.96);
});

test('controller: if the player ignores speed changes, it turns them off and never seeks for moderate drift', () => {
  const r = simulate({ rateHonoured: false, startDrift: -0.6, seconds: 1200 });
  assert.strictEqual(r.g.rateWorks, false);
  assert.strictEqual(r.resyncs, 0, 'no mid-scene seeks for a 0.6 s error');
  assert.strictEqual(r.g.advise, true, 'but it suggests a manual re-sync');
});

test('controller: emergency seeks only when ≥ 2 s off for 5 readings, then at most every 5 min (doubling)', () => {
  const g = new C.DriftGuard(false);
  g.restart(0);
  const times = [];
  for (let t = 3000; t <= 3600000; t += 1000) {
    const a = g.update(-4, t);                 // a player that keeps losing it
    if (a.kind === 'resync') { times.push(t); g.restart(t); }
  }
  assert.ok(times[0] >= 7000, 'needs 5 readings first');
  const gaps = times.slice(1).map((x, i) => x - times[i]);
  assert.ok(gaps.every(gp => gp >= 300000), 'never twice within 5 minutes');
  for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i] >= gaps[i - 1]);
  assert.ok(times.length <= 5, `${times.length} emergency seeks in an hour`);
});

test('controller: disableRate (the TV seeked by itself) stops speed changes immediately', () => {
  const g = new C.DriftGuard(null);
  g.restart(0);
  g.update(-0.3, 3000);
  g.disableRate();
  assert.strictEqual(g.update(-0.3, 4000).kind, 'ok');
  assert.strictEqual(new C.DriftGuard(false).rateWorks, false, 'remembered across launches');
});

// ── Time zones & midnights around the world ───────────────────────────────

test('zone table: unique ids, east to west, plausible offsets', () => {
  const ids = new Set(C.ZONES.map(z => z.id));
  assert.strictEqual(ids.size, C.ZONES.length);
  for (let i = 1; i < C.ZONES.length; i++) assert.ok(C.ZONES[i].offsetMin < C.ZONES[i - 1].offsetMin);
  assert.strictEqual(C.zoneById('kiritimati').offsetMin, 14 * 60);
  assert.strictEqual(C.zoneById('baker').offsetMin, -12 * 60);
  assert.strictEqual(C.zoneById('auckland').offsetMin, 13 * 60, 'NZ summer time on New Year');
  assert.strictEqual(C.zoneById('sydney').offsetMin, 11 * 60, 'Australian summer time on New Year');
  assert.strictEqual(C.zoneById('kathmandu').offsetMin, 5 * 60 + 45);
  assert.strictEqual(C.zoneById('nowhere'), null);
  assert.strictEqual(C.offsetLabel(345), 'UTC+05:45');
  assert.strictEqual(C.offsetLabel(-210), 'UTC\u221203:30');
});

test('zoned parts and midnights in a fixed time zone (independent of the TV zone)', () => {
  const t = Date.UTC(2026, 11, 31, 15, 0, 1, 250);          // 00:00:01.25 on Jan 1 in Tokyo
  assert.deepStrictEqual(C.zonedParts(t, 540), { y: 2027, mo: 0, d: 1, wd: 5, h: 0, mi: 0, s: 1, ms: 250 });
  assert.strictEqual(C.nearestMidnight(Date.UTC(2026, 11, 31, 10), 540), Date.UTC(2026, 11, 31, 15));   // 19:00 Tokyo → its coming midnight
  assert.strictEqual(C.nearestMidnight(Date.UTC(2026, 11, 31, 20), 540), Date.UTC(2026, 11, 31, 15));   // 05:00 Tokyo → the one just passed
  assert.strictEqual(C.nearestMidnight(Date.UTC(2027, 0, 1, 3), -300), Date.UTC(2027, 0, 1, 5));         // 22:00 New York
  assert.strictEqual(C.startOfDay(Date.UTC(2027, 0, 1, 3), -300), Date.UTC(2026, 11, 31, 5));
  // null = the TV's own zone (this test runs in America/New_York)
  assert.strictEqual(C.nearestMidnight(local(2026, 12, 31, 22), null), local(2027, 1, 1));
});

test('next occurrence of a time of day in a fixed zone', () => {
  const nine = 21 * 3600;
  assert.strictEqual(C.nextOccurrence(nine, Date.UTC(2026, 11, 10, 8), 5000, 5760, 540), Date.UTC(2026, 11, 10, 12));
  assert.strictEqual(C.nextOccurrence(nine, Date.UTC(2026, 11, 10, 13), 5000, 5760, 540), Date.UTC(2026, 11, 11, 12));
});

test('world midnights: every zone once, from Kiritimati to Baker Island', () => {
  const list = C.worldMidnights(Date.UTC(2026, 11, 31), Date.UTC(2027, 0, 2));
  assert.strictEqual(list.length, C.ZONES.length);
  assert.strictEqual(list[0].zone.id, 'kiritimati');
  assert.strictEqual(list[0].atMs, Date.UTC(2026, 11, 31, 10));
  assert.strictEqual(list.find(e => e.zone.id === 'tokyo').atMs, Date.UTC(2026, 11, 31, 15));
  assert.strictEqual(list.find(e => e.zone.id === 'kathmandu').atMs, Date.UTC(2026, 11, 31, 18, 15));
  assert.strictEqual(list.find(e => e.zone.id === 'newyork').atMs, Date.UTC(2027, 0, 1, 5));
  assert.strictEqual(list[list.length - 1].zone.id, 'baker');
  assert.ok(list.every(e => e.year === 2027));
});

test('due celebrations: only what passed since the last check', () => {
  const tokyo = Date.UTC(2026, 11, 31, 15);
  assert.deepStrictEqual(C.dueCelebrations(tokyo - 100, tokyo).map(e => e.zone.id), ['tokyo']);
  assert.deepStrictEqual(C.dueCelebrations(tokyo, tokyo + 100), []);       // not twice
  assert.deepStrictEqual(C.dueCelebrations(tokyo - 200, tokyo - 100), []);
  assert.deepStrictEqual(C.dueCelebrations(tokyo + 5, tokyo - 5), []);      // clock went backwards
});

test('next world midnight skips your own time zone', () => {
  const before = Date.UTC(2027, 0, 1, 4, 59);                       // a minute before New York's midnight
  assert.strictEqual(C.nextWorldMidnight(before, 0).zone.id, 'newyork');
  assert.strictEqual(C.nextWorldMidnight(before, -300).zone.id, 'chicago');
  assert.strictEqual(C.nextWorldMidnight(Date.UTC(2027, 0, 1, 13), -300), null, 'nothing left until next year');
});

test('clock format: 12-hour with am/pm by default, or 24-hour', () => {
  const at = (h, mi, s) => ({ h, mi, s });
  assert.deepStrictEqual(C.formatClock(at(0, 0, 0), false), { hms: '12:00:00', suffix: 'am' });    // midnight
  assert.deepStrictEqual(C.formatClock(at(0, 0, 0), true), { hms: '00:00:00', suffix: '' });
  assert.deepStrictEqual(C.formatClock(at(9, 5, 7), false), { hms: '9:05:07', suffix: 'am' });
  assert.deepStrictEqual(C.formatClock(at(12, 0, 1), false), { hms: '12:00:01', suffix: 'pm' });   // noon
  assert.deepStrictEqual(C.formatClock(at(23, 59, 59), false), { hms: '11:59:59', suffix: 'pm' });
  assert.deepStrictEqual(C.formatClock(at(23, 59, 59), true), { hms: '23:59:59', suffix: '' });
  assert.deepStrictEqual(C.formatClock(at(23, 42, 59), false, true), { hms: '11:42', suffix: 'pm' });   // hour:minute only
  assert.deepStrictEqual(C.formatClock(at(7, 5, 9), true, true), { hms: '07:05', suffix: '' });
  const st = new C.Settings(fakeStorage());
  assert.strictEqual(st.clock24(), false);
  st.setClock24(true);
  assert.strictEqual(st.clock24(), true);
  assert.strictEqual(st.seekWhilePlaying(), false);
  st.setSeekWhilePlaying(true);
  assert.strictEqual(st.seekWhilePlaying(), true);
});

test('settings: time zone and display options', () => {
  const st = new C.Settings(fakeStorage());
  assert.strictEqual(st.timeZone(), null);
  assert.strictEqual(st.homeOffsetMin(), null);
  st.setTimeZone('tokyo');
  assert.strictEqual(st.timeZone().name, 'Tokyo');
  assert.strictEqual(st.homeOffsetMin(), 540);
  st.setTimeZone('atlantis');
  assert.strictEqual(st.timeZone(), null, 'unknown ids fall back to the TV setting');
  assert.strictEqual(st.cornerClock(), false);
  assert.strictEqual(st.fireworks(), true);
  assert.strictEqual(st.worldMidnights(), true);
  st.setCornerClock(true); st.setFireworks(false); st.setWorldMidnights(false);
  assert.strictEqual(st.cornerClock(), true);
  assert.strictEqual(st.fireworks(), false);
  assert.strictEqual(st.worldMidnights(), false);
  // Your midnight follows the chosen zone.
  st.setTimeZone('tokyo');
  assert.strictEqual(st.schedule(Date.UTC(2026, 11, 31, 10), 5760).target, Date.UTC(2026, 11, 31, 15));
});

test('settings survive a throwing storage', () => {
  const st = new C.Settings({ getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); } });
  st.setAnchor(10);
  close(st.anchor(), C.parseTimecode(C.DEFAULT_ANCHOR));
  assert.ok(st.clockCorrection());
});

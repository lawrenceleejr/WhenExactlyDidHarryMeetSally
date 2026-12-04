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

test('settings: test target expires back to midnight by itself', () => {
  const st = new C.Settings(fakeStorage());
  st.setAnchor(5000);
  const dur = 5760;
  const now = local(2026, 12, 20, 20);
  st.setCustomTarget(now + 180000);
  const a = st.schedule(now, dur);
  assert.strictEqual(a.target, now + 180000);
  assert.ok(a.custom);
  const later = now + (180 + 760 + 1) * 1000;
  const b = st.schedule(later, dur);
  assert.strictEqual(st.customTarget(), null);
  assert.strictEqual(b.target, local(2026, 12, 21));
  assert.ok(!b.custom);
});

test('settings survive a throwing storage', () => {
  const st = new C.Settings({ getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); } });
  st.setAnchor(10);
  close(st.anchor(), C.parseTimecode(C.DEFAULT_ANCHOR));
  assert.ok(st.clockCorrection());
});

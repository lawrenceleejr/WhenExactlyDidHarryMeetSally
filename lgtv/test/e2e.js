// End-to-end check of the LG app in headless Chromium with a synthetic movie.
//
//   node lgtv/test/e2e.js            (needs ffmpeg and Playwright)
//
// Generates a 3-minute VP9 test clip with the "anchor" at 2:00 and runs the
// app three ways:
//   desktop — Chromium as is (frame-accurate seeks, speed changes work);
//   tv      — like the real LG in the photo: after a seek, currentTime REPORTS
//             the requested time, but playback actually starts from the keyframe
//             before it (keyframes every 10 s); changing playbackRate restarts
//             from a keyframe and reads back as 1; play() starts 200 ms late;
//   tv-rate — the same seeking behaviour, but speed changes work, and the TV
//             clock runs 0.3 % fast, so the speed controller has drift to track.
// Checks, in each:
//   1. it starts playing straight away and settles in sync, without mid-play seeks;
//   2. it stays in sync with no seeks at all;
//   3. pause shows the app clock to the second; Clock adjust moves/resets it;
//   4. resume jumps ahead and is in sync;
//   5. the settings menu works and an anchor nudge causes no seek;
//   6. a missing first movie path falls back to the next one;
//   7. at the end of the movie it goes round again, in sync;
//   (tv)      speed changes are tested invisibly at the first start and turned off;
//   (desktop) corner clock, tenths in the last 5 minutes, fireworks at the
//             countdown, a midnight elsewhere, and the time-zone setting;
//   (tv-rate) speed control stays on and holds the drift down.
'use strict';
const WEBOS_UA = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.128 Safari/537.36 WebAppManager';
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const appDir = path.resolve(__dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'midnight-e2e-'));
const clip = path.join(work, 'clip.webm');
execFileSync('ffmpeg', ['-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24',
  '-f', 'lavfi', '-i', 'sine=f=440:sample_rate=48000',
  '-t', '180', '-c:v', 'libvpx-vp9', '-b:v', '150k', '-deadline', 'realtime', '-cpu-used', '8',
  '-c:a', 'libopus', '-b:a', '32k', clip]);
const DURATION = 180;
const ANCHOR = 120;

const tvPlayer = ({ rateWorks, skew, kf = 10 }) => `(() => {
  const KF = t => Math.max(0, Math.floor((t - 3) / ${kf}) * ${kf} + 3);
  const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true,
    get() { return this.__reported != null ? this.__reported : ct.get.call(this); },
    set(v) { this.__reported = v; ct.set.call(this, KF(v));
      const el = this; setTimeout(() => { if (!el.paused) el.__reported = null; }, 600); } });
  document.addEventListener('playing', e => { e.target.__reported = null; }, true);
  ${rateWorks ? '' : `Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', { configurable: true,
    get() { return 1; }, set(v) { if (v !== 1) ct.set.call(this, KF(ct.get.call(this))); } });`}
  // play() starts 200 ms late — and, like a real browser, a pause() in the meantime cancels it.
  const play = HTMLMediaElement.prototype.play, pause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.play = function () {
    const el = this, token = el.__playToken = (el.__playToken || 0) + 1;
    return new Promise((res, rej) => setTimeout(() => {
      if (el.__playToken !== token) { const e = new Error('aborted by pause()'); e.name = 'AbortError'; rej(e); return; }
      play.call(el).then(res, rej);
    }, 200)); };
  HTMLMediaElement.prototype.pause = function () { this.__playToken = (this.__playToken || 0) + 1; return pause.call(this); };
  ${skew ? `const realNow = Date.now, t0 = realNow(); Date.now = () => t0 + (realNow() - t0) * ${1 + skew};` : ''}
})();`;
// Like the real TV (bug report): the next seek made while paused is ignored — 'seeked' still fires,
// and the position and the reported currentTime stay exactly where they were.
// SAVE_NATIVE runs first; IGNORE_HOOK runs last, wrapping any TV emulation.
const SAVE_NATIVE = `window.__nativeCT = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');`;
const IGNORE_HOOK = `(() => {
  const outer = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  const nat = window.__nativeCT;
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true, get: outer.get,
    set(v) {
      if (window.__ignoreNextPausedSeek && this.paused) {
        window.__ignoreNextPausedSeek = false; window.__ignoredSeeks = (window.__ignoredSeeks || 0) + 1;
        nat.set.call(this, nat.get.call(this)); return;      // fires seeking/seeked, moves nothing
      }
      outer.set.call(this, v);
    } });
})();`;
const COUNT_SEEKS = `window.__seeks = 0; document.addEventListener('seeking', () => window.__seeks++, true);`;

let failures = 0;
function check(mode, name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${mode}] ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures++;
}

async function sample(page) {
  return page.evaluate((D) => {
    const m = window.__midnight, e = m.expected(), a = m.video.currentTime;
    let d = (a - e) % D; if (d > D / 2) d -= D; if (d < -D / 2) d += D;
    return { state: m.state(), expected: e, actual: a, drift: d, paused: m.video.paused, seeks: window.__seeks };
  }, DURATION);
}

async function waitPlaying(page, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await sample(page);
    if (s.state === 'playing' && !s.paused) return s;
    await page.waitForTimeout(250);
  }
  return sample(page);
}

/** Wait until playing and within `tol` for 5 s in a row; returns the last sample and how long it took. */
async function waitSteady(page, tol, ms) {
  const t0 = Date.now();
  let good = 0, s;
  while (Date.now() - t0 < ms) {
    await page.waitForTimeout(1000);
    s = await sample(page);
    good = s.state === 'playing' && !s.paused && Math.abs(s.drift) < tol ? good + 1 : 0;
    if (good >= 5) break;
  }
  return Object.assign(s, { took: (Date.now() - t0) / 1000, steady: good >= 5 });
}

async function suite(browser, mode) {
  const tv = mode !== 'desktop';
  const rateOff = mode === 'tv';
  // Without speed control a start error (the TV's play-button lag, before it's learned) stays until the next re-sync.
  const TOL = rateOff ? 0.26 : 0.12;
  const settle = tv ? 6000 : 4000;
  // The first movie path doesn't exist, so every run also exercises the fallback.
  const url = q => 'file://' + path.join(appDir, 'index.html') + '?' + new URLSearchParams({
    src: 'file:///nonexistent/movie.mp4,file://' + clip, anchor: String(ANCHOR), noClockCheck: '', ...q });
  let learnedLatency = null;
  const newPage = async (ua, seed, kf) => {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 },
      userAgent: ua || (tv ? WEBOS_UA : undefined) });
    await page.addInitScript(SAVE_NATIVE);
    if (seed) await page.addInitScript(`try { localStorage.setItem('midnight.playLatencyMs', '${seed}'); } catch (e) {}`);
    if (tv) await page.addInitScript(tvPlayer({ rateWorks: !rateOff, skew: mode === 'tv-rate' ? 0.003 : 0, kf: kf || 10 }));
    await page.addInitScript(IGNORE_HOOK);
    await page.addInitScript(COUNT_SEEKS);
    return page;
  };

  // 1–5: countdown in 30 s → 1:30 into the movie.
  {
    const page = await newPage();
    const errs = []; page.on('pageerror', e => errs.push(e.message));
    await page.goto(url({ testIn: '30' }));
    let s = await waitPlaying(page, 15000);
    const cardHidden = !(await page.isVisible('#card'));
    s = await waitSteady(page, TOL, 40000);
    const g0 = await page.evaluate(() => ({ resyncs: window.__midnight.guard.resyncs, rate: window.__midnight.guard.rateWorks,
      stored: localStorage.getItem('midnight.rateWorks') }));
    check(mode, 'plays straight away and settles in sync, no mid-play seeks (no start screen)',
      s.steady && cardHidden && s.took < 30 && g0.resyncs === 0,
      `drift=${s.drift.toFixed(3)}s after ${s.took.toFixed(0)}s, ${g0.resyncs} mid-play re-sync(s)`);
    if (rateOff) {
      check(mode, 'speed changes tested invisibly at the first start and turned off for good',
        g0.rate === false && g0.stored === 'no', `rateWorks=${g0.rate} stored=${g0.stored}`);
    } else {
      check(mode, 'speed control stays on', g0.rate !== false, `rateWorks=${g0.rate}`);
    }
    learnedLatency = await page.evaluate(() => localStorage.getItem('midnight.playLatencyMs'));

    let seeks0 = s.seeks, worst = 0;
    for (let i = 0; i < 10; i++) { await page.waitForTimeout(1000); s = await sample(page); worst = Math.max(worst, Math.abs(s.drift)); }
    check(mode, 'stays in sync, no seeks at all', worst < TOL && s.seeks - seeks0 === 0,
      `worst drift ${worst.toFixed(3)}s, ${s.seeks - seeks0} seeks in 10 s`);

    await page.keyboard.press('Enter');          // OK → pause
    await page.waitForTimeout(4000);
    s = await sample(page);
    const pausedAt = s.actual;
    check(mode, 'pause holds the frame', s.state === 'paused' && s.paused, `state=${s.state}`);

    // Paused: the app's clock, to the second. Compare with this machine's clock (no correction in tests).
    const clockVsReal = () => page.evaluate(() => {
      const mt = /^(\d{1,2}):(\d\d):(\d\d)\s*(am|pm)?$/.exec(document.getElementById('pauseClockTime').textContent) || [];
      let h = +mt[1]; const m = +mt[2], sec = +mt[3];
      if (mt[4]) h = (h % 12) + (mt[4] === 'pm' ? 12 : 0);
      const d = new Date(); const shown = new Date(d); shown.setHours(h, m, sec, 0);
      let diff = (shown - d) / 1000; if (diff < -43200) diff += 86400; if (diff > 43200) diff -= 86400;
      return { visible: !document.getElementById('pauseClock').hidden, diff,
               text: document.getElementById('pauseClockTime').textContent,
               note: document.getElementById('pauseClockNote').textContent };
    });
    let c = await clockVsReal();
    check(mode, 'paused: shows the app clock to the second', c.visible && /^\d{1,2}:\d\d:\d\d\s*(am|pm)?$/.test(c.text) && c.diff > -1.2 && c.diff <= 0.2,
      `"${c.text}" (${c.diff.toFixed(2)} s vs real), note "${c.note}"`);
    await page.screenshot({ path: path.join(work, `${mode}-paused.png`) });
    // ▼ › Clock adjust › ▶ = +1 s, then OK resets it.
    await page.keyboard.press('ArrowDown');
    for (let i = 0; i < 15 && !/Clock adjust/.test(await page.textContent('#menuItems li.focus')); i++) {
      await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.press('ArrowRight');
    const adj = await page.evaluate(() => window.__midnight.settings.clockAdjustMs());
    await page.keyboard.press('Escape');
    c = await clockVsReal();
    check(mode, 'Clock adjust ▶ moves the app clock 1 s later', adj === 1000 && c.diff > -0.2 && c.diff <= 1.2 && /adjusted \+1 s/.test(c.note),
      `adjust=${adj} ms, "${c.text}" (${c.diff.toFixed(2)} s vs real), note "${c.note}"`);
    await page.keyboard.press('ArrowDown');
    for (let i = 0; i < 15 && !/Clock adjust/.test(await page.textContent('#menuItems li.focus')); i++) {
      await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.press('Enter');          // OK on Clock adjust → reset
    await page.keyboard.press('Escape');
    const reset = await page.evaluate(() => window.__midnight.settings.clockAdjustMs());
    check(mode, 'OK on Clock adjust resets it', reset === 0, `adjust=${reset}`);
    s = await sample(page);

    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');          // OK → resume, jumping ahead
    s = await waitPlaying(page, 20000);           // the TV may hold up to a keyframe gap first
    await page.waitForTimeout(settle);
    s = await sample(page);
    check(mode, 'resume jumps ahead and is in sync (learned start delay applied)',
      s.state === 'playing' && s.actual - pausedAt > 7 && Math.abs(s.drift) < (rateOff ? 0.1 : TOL),
      `jumped ${(s.actual - pausedAt).toFixed(2)}s, drift=${s.drift.toFixed(3)}s`);

    // Menu: ▼ opens; rows: Test 1, Test 3, Test 10, Rehearsal, Back to midnight, Anchor.
    await page.keyboard.press('ArrowDown');
    const menuShown = await page.isVisible('#menu');
    const before = await page.evaluate(() => window.__midnight.settings.anchor());
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown');
    const focused = await page.textContent('#menuItems li.focus');
    await page.keyboard.press('ArrowRight');
    const after = await page.evaluate(() => window.__midnight.settings.anchor());
    await page.screenshot({ path: path.join(work, `${mode}-menu.png`) });
    await page.keyboard.press('Escape');
    const menuHidden = !(await page.isVisible('#menu'));
    check(mode, 'menu opens, ▶ on Anchor adds 0.1 s, BACK closes',
      menuShown && /Anchor/.test(focused) && Math.abs(after - before - 0.1) < 1e-6 && menuHidden,
      `focused="${focused}" anchor ${before}→${after}`);

    // Speed control works a 0.1 s change off gradually (inaudibly); give it time, but never a seek.
    seeks0 = (await sample(page)).seeks;
    s = await waitSteady(page, TOL, 30000);
    check(mode, 'anchor nudge absorbed without any seek', s.steady && s.seeks - seeks0 === 0,
      `drift=${s.drift.toFixed(3)}s after ${s.took.toFixed(0)}s, ${s.seeks - seeks0} seeks`);

    await page.keyboard.press('ArrowUp');   // status readout
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(work, `${mode}-status.png`) });
    const statusText = await page.textContent('#status');
    check(mode, 'falls back to the second movie path when the first is missing', /clip\.webm/.test(statusText));
    check(mode, 'no page errors', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // Pause 30 s, then resume with the first seek ignored (as the real TV does while paused): playback
  // must come back within ~5 s, and the pause must not be learned as a "keyframe gap".
  {
    const page = await newPage(undefined, learnedLatency, 2);       // 2 s keyframes, like the re-encoded movie
    await page.goto(url({ testIn: '60' }));
    let s = await waitPlaying(page, 15000);
    s = await waitSteady(page, TOL, 30000);
    const gapBefore = await page.evaluate(() => window.__midnight.keyGap());
    await page.keyboard.press('Enter');                               // pause
    await page.waitForTimeout(30000);
    await page.evaluate(() => { window.__ignoreNextPausedSeek = true; });
    const t0 = Date.now();
    await page.keyboard.press('Enter');                               // resume
    let back = null;
    while (Date.now() - t0 < 20000) {
      s = await sample(page);
      if (s.state === 'playing' && !s.paused && Math.abs(s.drift) < TOL) { back = (Date.now() - t0) / 1000; break; }
      await page.waitForTimeout(100);
    }
    const after = await page.evaluate(() => ({ gap: window.__midnight.keyGap(), ignored: window.__ignoredSeeks || 0,
      stored: parseFloat(localStorage.getItem('midnight.keyGap') || '0') }));
    const bound = tv ? 6 : 5;
    // Desktop seeks exactly, so keyGap must not change at all. The TV emulations really do snap to 2 s
    // keyframes, so they may learn up to that — but never the 30 s pause.
    const gapOk = tv ? after.gap <= 2.05 : after.gap === gapBefore;
    check(mode, `30 s pause, resume with the first seek ignored: playing in sync within ~${bound} s, keyGap not polluted`,
      back !== null && back <= bound && after.ignored === 1 && gapOk && after.stored <= 3,
      `back after ${back === null ? '—' : back.toFixed(1)} s, ignored seeks ${after.ignored}, keyGap ${gapBefore} → ${after.gap} (stored ${after.stored})`);
    await page.close();
  }

  // 6: countdown was 40 s ago → 2:40 of 3:00; watch it go round (a second launch: delay already learned).
  {
    const page = await newPage(undefined, learnedLatency);
    await page.goto(url({ testIn: '-40' }));
    let s = await waitPlaying(page, 15000);
    const startPos = s.actual;
    await page.waitForTimeout(Math.max(0, (DURATION - s.expected) * 1000) + 12000);   // past the end, plus a keyframe hold
    s = await sample(page);
    check(mode, 'goes round again at the end of the movie, in sync',
      s.state === 'playing' && s.expected < 25 && startPos > 150 && Math.abs(s.drift) < TOL,
      `started at ${startPos.toFixed(1)}s, now ${s.actual.toFixed(2)}s (expected ${s.expected.toFixed(2)})`);
    await page.close();
  }

}

/** Corner clock, fireworks, time zones, world midnights (player-independent, so desktop only). */
async function features(browser) {
  const mode = 'features';
  const open = async (store, q) => {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errs = []; page.on('pageerror', e => errs.push(e.message));
    await page.addInitScript(`(() => { const s = ${JSON.stringify(store)};
      for (const k in s) try { localStorage.setItem('midnight.' + k, s[k]); } catch (e) {} })();`);
    await page.goto('file://' + path.join(appDir, 'index.html') + '?' + new URLSearchParams({
      src: 'file://' + clip, anchor: String(ANCHOR), noClockCheck: '', ...q }));
    await waitPlaying(page, 15000);
    return { page, errs };
  };
  const clockText = page => page.evaluate(() => document.getElementById('ccTime').textContent);

  // Far from the countdown: whole seconds, matching the app's clock.
  {
    const { page, errs } = await open({ cornerClock: 'on', clock24: 'on' }, { testIn: '900' });
    await page.waitForTimeout(300);
    const txt = await clockText(page);
    const appNow = await page.evaluate(() => { const d = new Date(window.__midnight.appNow());
      return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':'); });
    const visible = await page.isVisible('#cornerClock');
    check(mode, '24-hour corner clock: hour:minute only, 15 min out', visible && /^\d\d:\d\d$/.test(txt) && txt === appNow,
      `"${txt}" vs app clock ${appNow}`);
    const next = await page.textContent('#ccNext');
    check(mode, 'no "next midnight" line when no city is within 36 h', next === '' || /next: midnight in/.test(next), `"${next}"`);
    check(mode, 'no page errors (clock)', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // A keyGap polluted by the old bug (28.34 s on the real TV) is reset when the app loads.
  {
    const { page, errs } = await open({ keyGap: '28.34' }, { testIn: '900' });
    const kg = await page.evaluate(() => ({ live: window.__midnight.keyGap(), stored: localStorage.getItem('midnight.keyGap') }));
    check(mode, 'a saved keyGap above 3 s is reset on load', kg.live === 0 && parseFloat(kg.stored) === 0,
      `live ${kg.live}, stored ${kg.stored}`);
    check(mode, 'no page errors (keyGap reset)', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // 12-hour (the default): no leading zero, am/pm.
  {
    const { page, errs } = await open({ cornerClock: 'on' }, { testIn: '900' });
    await page.waitForTimeout(300);
    const txt = await clockText(page);
    const want = await page.evaluate(() => { const d = new Date(window.__midnight.appNow());
      return (d.getHours() % 12 || 12) + ':' + String(d.getMinutes()).padStart(2, '0') + (d.getHours() < 12 ? 'am' : 'pm'); });
    check(mode, '12-hour corner clock (default): hour:minute with am/pm', txt === want, `"${txt}" vs ${want}`);
    check(mode, 'no page errors (12-hour)', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // Inside the last 5 minutes: tenths, redrawn every frame; then fireworks at the countdown.
  {
    const { page, errs } = await open({ cornerClock: 'on' }, { testIn: '12' });
    await page.waitForTimeout(300);
    const a = await clockText(page);
    await page.waitForTimeout(170);
    const b = await clockText(page);
    check(mode, 'last 5 minutes: tenths of a second, updating (12-hour)', /^\d{1,2}:\d\d:\d\d\.\d(am|pm)$/.test(a) && a !== b, `"${a}" then "${b}"`);
    await page.screenshot({ path: path.join(work, 'features-clock-tenths.png') });
    // Wait for the countdown (12 s after load).
    const deadline = Date.now() + 20000;
    let fw = { active: false };
    while (Date.now() < deadline) {
      fw = await page.evaluate(() => ({ active: window.__midnight.fireworks.active(), n: window.__midnight.fireworks.count(),
        toast: document.getElementById('toast').textContent, t: window.__midnight.appNow() }));
      if (fw.active && fw.n > 0) break;
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(1800);
    await page.screenshot({ path: path.join(work, 'features-fireworks.png') });
    const later = await page.evaluate(() => ({ n: window.__midnight.fireworks.count(), canvas: !document.getElementById('fireworks').hidden }));
    check(mode, 'fireworks launch from the clock at the countdown, with "Happy New Year!"',
      fw.active && later.canvas && later.n > 20 && /Happy New Year!/.test(fw.toast), `sparks=${later.n} toast="${fw.toast}"`);
    check(mode, 'no page errors (fireworks)', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // A midnight elsewhere: toast with the city, a small burst. Fireworks off → no rockets, still the toast.
  {
    const { page, errs } = await open({ cornerClock: 'on' }, { testIn: '900' });
    await page.evaluate(() => window.__midnight.celebrate('Tokyo'));
    await page.waitForTimeout(1500);
    const t1 = await page.evaluate(() => ({ toast: document.getElementById('toast').textContent, n: window.__midnight.fireworks.count() }));
    await page.screenshot({ path: path.join(work, 'features-world.png') });
    check(mode, 'a midnight elsewhere: "Happy New Year, Tokyo!" and a small burst', /Happy New Year, Tokyo!/.test(t1.toast) && t1.n > 0,
      `toast="${t1.toast}" sparks=${t1.n}`);
    check(mode, 'no page errors (world)', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // Time zone: the clock shows Tokyo time whatever the machine's zone.
  {
    const { page, errs } = await open({ cornerClock: 'on', clock24: 'on', timeZone: 'tokyo' }, { testIn: '900' });
    await page.waitForTimeout(300);
    const txt = await clockText(page);
    const tokyo = await page.evaluate(() => { const d = new Date(window.__midnight.appNow() + 540 * 60000);
      return [d.getUTCHours(), d.getUTCMinutes()].map(n => String(n).padStart(2, '0')).join(':'); });
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(200);
    const status = await page.textContent('#status');
    check(mode, 'time zone setting: the clock shows Tokyo time', txt === tokyo && /Tokyo \(UTC\+09:00\)/.test(status),
      `"${txt}" vs Tokyo ${tokyo}`);
    check(mode, 'no page errors (time zone)', errs.length === 0, errs.join('; '));
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  await features(browser);
  for (const mode of ['desktop', 'tv', 'tv-rate']) await suite(browser, mode);
  await browser.close();
  console.log(`\nscreenshots in ${work}`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

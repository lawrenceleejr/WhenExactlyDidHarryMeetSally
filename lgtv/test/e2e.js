// End-to-end check of the LG app in headless Chromium with a synthetic movie.
//
//   node lgtv/test/e2e.js            (needs ffmpeg and Playwright)
//
// Generates a 3-minute VP9 test clip with the "anchor" at 2:00 and runs the
// app twice:
//   desktop — Chromium as is (frame-accurate seeks, speed changes work);
//   tv      — with an LG webOS user agent and a pessimistic TV player, like the one that made the first
//             version jump back once a second: seeks land on the keyframe
//             before (keyframes every 10 s), changing playbackRate restarts
//             from a keyframe and reads back as 1, and play() starts 200 ms late.
// Checks, in both:
//   1. it starts playing straight away, in sync (repeat mode: no start screen);
//   2. pause → wait → resume jumps ahead and is in sync;
//   3. it stays in sync, with no seek loop;
//   4. the settings menu opens/closes and ◀▶ nudges the anchor;
//   4b. paused, it shows the app's clock to the second, and Clock adjust moves it;
//   5. a missing first movie path falls back to the next one;
//   6. at the end of the movie it goes round again, in sync;
//   7. (tv) if speed corrections are tried on a player whose speed changes
//      restart from a keyframe, the app notices, turns them off for good,
//      and recovers.
const WEBOS_UA = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.128 Safari/537.36 WebAppManager';
'use strict';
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

const TV_PLAYER = `(() => {
  const KF = t => Math.max(0, Math.floor((t - 3) / 10) * 10 + 3);
  const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true,
    get() { return ct.get.call(this); }, set(v) { ct.set.call(this, KF(v)); } });
  Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', { configurable: true,
    get() { return 1; }, set(v) { if (v !== 1) ct.set.call(this, KF(ct.get.call(this))); } });
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const el = this; return new Promise((res, rej) => setTimeout(() => play.call(el).then(res, rej), 200)); };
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
  const tv = mode === 'tv';
  const TOL = tv ? 0.26 : 0.12;   // without working speed nudges the app tolerates up to 0.25 s
  const settle = tv ? 6000 : 4000;
  // The first movie path doesn't exist, so every run also exercises the fallback.
  const url = q => 'file://' + path.join(appDir, 'index.html') + '?' + new URLSearchParams({
    src: 'file:///nonexistent/movie.mp4,file://' + clip, anchor: String(ANCHOR), noClockCheck: '', ...q });
  let learnedLatency = null;
  const newPage = async (ua, seed) => {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 },
      userAgent: ua || (tv ? WEBOS_UA : undefined) });
    if (seed) await page.addInitScript(`try { localStorage.setItem('midnight.playLatencyMs', '${seed}'); } catch (e) {}`);
    if (tv) await page.addInitScript(TV_PLAYER);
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
    // First launch on a TV: it may re-sync once while it learns the play-button delay.
    s = await waitSteady(page, TOL, 40000);
    const resyncs = await page.evaluate(() => window.__midnight.guard.resyncs);
    check(mode, 'plays straight away and settles in sync (no start screen)',
      s.steady && cardHidden && s.took < 30 && resyncs <= 1,
      `drift=${s.drift.toFixed(3)}s after ${s.took.toFixed(0)}s, ${resyncs} re-sync(s)`);
    learnedLatency = await page.evaluate(() => localStorage.getItem('midnight.playLatencyMs'));

    let seeks0 = s.seeks, worst = 0;
    for (let i = 0; i < 10; i++) { await page.waitForTimeout(1000); s = await sample(page); worst = Math.max(worst, Math.abs(s.drift)); }
    check(mode, 'stays in sync, no seek loop', worst < TOL && s.seeks - seeks0 <= 1,
      `worst drift ${worst.toFixed(3)}s, ${s.seeks - seeks0} seeks in 10 s`);

    await page.keyboard.press('Enter');          // OK → pause
    await page.waitForTimeout(4000);
    s = await sample(page);
    const pausedAt = s.actual;
    check(mode, 'pause holds the frame', s.state === 'paused' && s.paused, `state=${s.state}`);

    // Paused: the app's clock, to the second. Compare with this machine's clock (no correction in tests).
    const clockVsReal = () => page.evaluate(() => {
      const [h, m, sec] = document.getElementById('pauseClockTime').textContent.split(':').map(Number);
      const d = new Date(); const shown = new Date(d); shown.setHours(h, m, sec, 0);
      let diff = (shown - d) / 1000; if (diff < -43200) diff += 86400; if (diff > 43200) diff -= 86400;
      return { visible: !document.getElementById('pauseClock').hidden, diff,
               text: document.getElementById('pauseClockTime').textContent,
               note: document.getElementById('pauseClockNote').textContent };
    });
    let c = await clockVsReal();
    check(mode, 'paused: shows the app clock to the second', c.visible && /^\d\d:\d\d:\d\d$/.test(c.text) && c.diff > -1.2 && c.diff <= 0.2,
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
      s.state === 'playing' && s.actual - pausedAt > 7 && Math.abs(s.drift) < (tv ? 0.1 : TOL),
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

    seeks0 = (await sample(page)).seeks;
    await page.waitForTimeout(4000);
    s = await sample(page);
    check(mode, 'anchor nudge handled without a seek loop', s.state === 'playing' && Math.abs(s.drift) < TOL && s.seeks - seeks0 <= 1,
      `drift=${s.drift.toFixed(3)}s, ${s.seeks - seeks0} seeks`);

    await page.keyboard.press('ArrowUp');   // status readout
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(work, `${mode}-status.png`) });
    const statusText = await page.textContent('#status');
    check(mode, 'falls back to the second movie path when the first is missing', /clip\.webm/.test(statusText));
    check(mode, 'no page errors', errs.length === 0, errs.join('; '));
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

  // 7: the backstop — a non-webOS user agent, so speed corrections get tried on the bad player.
  if (tv) {
    const page = await newPage('Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537.36');
    await page.goto(url({ testIn: '40' }));
    await waitPlaying(page, 15000);
    let s, off = false;
    const end = Date.now() + 40000;
    while (Date.now() < end) {
      await page.waitForTimeout(1000);
      off = await page.evaluate(() => window.__midnight.guard.rateWorks === false);
      if (off) break;
    }
    s = await waitSteady(page, TOL, 60000);
    const stored = await page.evaluate(() => localStorage.getItem('midnight.rateWorks'));
    check(mode, 'speed changes that make the TV jump are detected, turned off for good, and it recovers',
      off && stored === 'no' && s.steady,
      `rateWorks off=${off} stored=${stored} drift=${s.drift.toFixed(3)}s, steady after ${s.took.toFixed(0)}s`);
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  for (const mode of ['desktop', 'tv']) await suite(browser, mode);
  await browser.close();
  console.log(`\nscreenshots in ${work}`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

// End-to-end check of the LG app in headless Chromium with a synthetic movie.
//
//   node lgtv/test/e2e.js            (needs ffmpeg and Playwright)
//
// Generates a 3-minute VP9 test clip with the "anchor" at 2:00, then checks:
//   1. launched mid-movie it locks on to where it should be;
//   2. pause → wait → resume jumps ahead and is still in sync;
//   3. launched before the start time it waits, then starts by itself on time;
//   4. the settings menu opens/closes and ◀▶ nudges the anchor;
//   5. a missing first movie path falls back to the next one.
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

const ANCHOR = 120;
const TOL = 0.12;   // seconds; what we expect after the drift guard settles
let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures++;
}

async function sample(page) {
  return page.evaluate(() => {
    const m = window.__midnight;
    return { state: m.state(), expected: m.expected(), actual: m.video.currentTime, paused: m.video.paused, rate: m.video.playbackRate };
  });
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  // The first movie path doesn't exist, so every run also exercises the fallback.
  const url = q => 'file://' + path.join(appDir, 'index.html') + '?' + new URLSearchParams({ src: 'file:///nonexistent/movie.mp4,file://' + clip, anchor: String(ANCHOR), noClockCheck: '', ...q });

  // 1 + 2: countdown in 30 s → we're at 1:30 in the movie.
  {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errs = []; page.on('pageerror', e => errs.push(e.message));
    await page.goto(url({ testIn: '30' }));
    await page.waitForTimeout(5000);
    let s = await sample(page);
    check('locks on mid-movie', s.state === 'playing' && Math.abs(s.actual - s.expected) < TOL,
      `state=${s.state} drift=${(s.actual - s.expected).toFixed(3)}s at ${s.expected.toFixed(2)}s`);

    await page.keyboard.press('Enter');          // OK → pause
    await page.waitForTimeout(4000);
    s = await sample(page);
    const pausedAt = s.actual;
    check('pause holds the frame', s.state === 'paused' && s.paused, `state=${s.state}`);
    await page.screenshot({ path: path.join(work, 'paused.png') });

    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');          // OK → resume, jumping ahead
    await page.waitForTimeout(4000);
    s = await sample(page);
    check('resume jumps ahead and stays in sync',
      s.state === 'playing' && s.actual - pausedAt > 7 && Math.abs(s.actual - s.expected) < TOL,
      `jumped ${(s.actual - pausedAt).toFixed(2)}s, drift=${(s.actual - s.expected).toFixed(3)}s`);

    // Sustained: sample a few times over 6 s.
    let worst = 0;
    for (let i = 0; i < 6; i++) { await page.waitForTimeout(1000); s = await sample(page); worst = Math.max(worst, Math.abs(s.actual - s.expected)); }
    check('stays in sync', worst < TOL, `worst drift ${worst.toFixed(3)}s`);

    // 4: menu
    await page.keyboard.press('ArrowDown');
    const menuShown = await page.isVisible('#menu');
    const before = await page.evaluate(() => window.__midnight.settings.anchor());
    // Rows: Test 1, Test 3, Test 10, Rehearsal, Back to midnight (a test target is set), Anchor
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown');
    const focused = await page.textContent('#menuItems li.focus');
    await page.keyboard.press('ArrowRight');
    const after = await page.evaluate(() => window.__midnight.settings.anchor());
    await page.screenshot({ path: path.join(work, 'menu.png') });
    await page.keyboard.press('Escape');
    const menuHidden = !(await page.isVisible('#menu'));
    check('menu opens, ▶ on Anchor adds 0.1 s, BACK closes',
      menuShown && /Anchor/.test(focused) && Math.abs(after - before - 0.1) < 1e-6 && menuHidden,
      `focused="${focused}" anchor ${before}→${after}`);

    await page.waitForTimeout(3500);   // drift guard absorbs the 0.1 s change smoothly
    s = await sample(page);
    check('anchor nudge absorbed without a jump', s.state === 'playing' && Math.abs(s.actual - s.expected) < TOL,
      `drift=${(s.actual - s.expected).toFixed(3)}s rate=${s.rate}`);

    await page.keyboard.press('ArrowUp');   // status overlay
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(work, 'status.png') });
    const statusText = await page.textContent('#status');
    check('falls back to the second movie path when the first is missing', /clip\.webm/.test(statusText));
    check('no page errors', errs.length === 0, errs.join('; '));
    await page.close();
  }

  // 3: countdown in 126 s → movie starts in 6 s.
  {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.goto(url({ testIn: '126' }));
    await page.waitForTimeout(1500);
    let s = await sample(page);
    const cardText = await page.textContent('#cardSub');
    await page.screenshot({ path: path.join(work, 'waiting.png') });
    check('waits with a countdown card before the start time', s.state === 'waiting' && /begins in/.test(cardText), `"${cardText}"`);
    await page.waitForTimeout(7500);
    s = await sample(page);
    check('starts by itself on time', s.state === 'playing' && Math.abs(s.actual - s.expected) < TOL && s.expected > 2.5,
      `pos=${s.actual.toFixed(2)} expected=${s.expected.toFixed(2)}`);
    await page.close();
  }

  await browser.close();
  console.log(`\nscreenshots in ${work}`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

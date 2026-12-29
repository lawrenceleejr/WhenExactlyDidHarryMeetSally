/*
 * Midnight Player for LG webOS.
 *
 * The movie plays on repeat, timed so that the repeat playing at midnight hits
 * the crowd's "Happy New Year!" exactly at 00:00:00.
 *
 * Every (re)start — launch, play after pause, returning to the app, a changed
 * setting, the end of a repeat — is a "probe start":
 *   1. seek AHEAD of where the movie should be;
 *   2. play muted with the picture hidden until the position really advances,
 *      then pause and read the TRUE position. (LG's player reports the exact
 *      seek target, then actually plays from the keyframe before it.)
 *   3. hold until the clock reaches that position, then play with sound.
 * While playing, a proportional speed controller (core.js) keeps it locked
 * without seeking; it seeks mid-scene only in an emergency.
 *
 * Remote:  OK / ▶❚❚  pause, or resume (jumping ahead to stay on time)
 *          ▲ / BLUE  status readout          ▼ / RED  settings
 *          BACK      close readout/settings (never exits by accident)
 */
(function () {
  'use strict';
  var C = window.MidnightCore;

  var KEY = {
    ok: [13], back: [461, 27], toggle: [179, 32, 10252], play: [415], pause: [19],
    up: [38], down: [40], left: [37], right: [39], red: [403], blue: [406]
  };
  function is(k, list) { return list.indexOf(k) >= 0; }
  function $(id) { return document.getElementById(id); }

  // ── Setup ───────────────────────────────────────────────────────────────
  var params = {};
  location.search.replace(/^\?/, '').split('&').forEach(function (kv) {
    if (!kv) return;
    var i = kv.indexOf('=');
    params[decodeURIComponent(i < 0 ? kv : kv.slice(0, i))] = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1));
  });

  var storage;
  try { storage = window.localStorage; storage.getItem('x'); } catch (e) {
    var mem = {};
    storage = { getItem: function (k) { return k in mem ? mem[k] : null; },
                setItem: function (k, v) { mem[k] = String(v); }, removeItem: function (k) { delete mem[k]; } };
  }
  var settings = new C.Settings(storage);
  if (params.anchor) { var pa = C.parseTimecode(params.anchor); if (pa !== null) settings.setAnchor(pa); }

  var video = $('movie'), keepawake = $('keepawake');
  var cardTitle = $('cardTitle'), cardSub = $('cardSub'), cardNote = $('cardNote'), card = $('card');
  var pauseEl = $('pause'), statusEl = $('status'), banner = $('banner');
  var pauseClock = $('pauseClock'), pauseClockTime = $('pauseClockTime'), pauseClockNote = $('pauseClockNote');
  var menuEl = $('menu'), menuInfo = $('menuInfo'), menuList = $('menuItems'), anchorInput = $('anchorInput');
  var cornerClock = $('cornerClock'), ccTime = $('ccTime'), ccNext = $('ccNext'), toast = $('toast');
  var fireworks = new window.Fireworks($('fireworks'));

  var state = 'loading', failMessage = '';
  var ready = false, duration = 0;
  var generation = 0;            // bumped on every pause/seek; stale callbacks check it
  var pausedAt = null, startingSince = 0, lastToggle = 0, lastDriftCheck = 0;
  var lastDrift = null;
  var guard = new C.DriftGuard(settings.rateWorks());
  var playLatencyMs = settings.playLatencyMs();   // learned: how late play() starts on this TV
  var KEYGAP_MAX = 3;                             // s; never aim further ahead than this by default
  var keyGap = settings.keyGap();                 // learned: longest keyframe gap seen (capped)
  if (keyGap > KEYGAP_MAX) { keyGap = 0; settings.setKeyGap(0); }   // undo values learned from failed seeks
  var lastSeek = null, syncPlayAt = null, ourSeek = false, rateProbed = false;
  var stalls = 0, lastStallAt = null, seekFailures = 0;
  var MAX_LEAD = 30;                              // s; covers keyframes up to ~30 s apart
  var overlay = false, menuOpen = false, menuIndex = 0, editingAnchor = false;
  var rehearsalTod = 21 * 3600;
  var clock = { sample: null, status: 'pending', source: '' };

  /** Wall clock, optionally corrected against internet time. */
  /** The app's clock: the TV's, plus internet-time correction (if any), plus your manual adjustment. */
  function autoCorrectionMs() {
    var s = clock.sample;
    return s && settings.clockCorrection() && C.shouldApply(s) ? s.offset : 0;
  }
  function now() { return Date.now() + autoCorrectionMs() + settings.clockAdjustMs(); }
  function schedule(t) { return settings.schedule(t === undefined ? now() : t, duration); }
  /** Calendar parts in your time zone (Settings › Time zone, or the TV's). */
  function parts(ms) { return C.zonedParts(ms, settings.homeOffsetMin()); }
  /** Your UTC offset at an instant, in minutes. */
  function homeOffsetAt(ms) { var o = settings.homeOffsetMin(); return o === null ? C.localOffsetMin(ms) : o; }

  // ── Loading ─────────────────────────────────────────────────────────────
  video.addEventListener('loadedmetadata', function () {
    duration = video.duration;
    if (!isFinite(duration) || duration <= 0) return fail('The movie has no usable length.');
    if (params.testIn) settings.setCustomTarget(now() + parseFloat(params.testIn) * 1000);
    ready = true;
    evaluate();
  });
  // Where the movie may be: inside the app (tools/lgtv_deploy.py puts it there as a
  // hard link or symlink; package_lg.sh can pack it in), or in the deploy script's store.
  var candidates = params.src ? params.src.split(',') :
    ['movie/movie.mp4', 'file:///media/developer/midnight/movie.mp4'];
  var candidateIndex = 0;
  function loadCandidate() {
    video.src = candidates[candidateIndex];
    video.load();
  }
  video.addEventListener('error', function () {
    if (ready) return;   // errors after load are handled by the drift/stall logic
    if (candidateIndex + 1 < candidates.length) { candidateIndex++; loadCandidate(); return; }
    fail('Couldn’t load the movie' + (video.error ? ' (error ' + video.error.code + ')' : '') +
         '. Tried:\n' + candidates.join('\n') +
         '\nRun tools/lgtv_deploy.py status from your computer to see what’s on the TV.');
  });
  // End of a repeat: go round again, in sync.
  video.addEventListener('ended', function () { if (state === 'playing') syncStart(0.5); });
  // A seek we didn't ask for (some TVs restart from a keyframe when the speed changes):
  // stop using speed changes on this TV for good.
  video.addEventListener('seeking', function () {
    if (!ourSeek && state === 'playing' && guard.rateWorks !== false) {
      guard.disableRate();
      settings.setRateWorks(false);
    }
  });
  // Log stalls (the player running out of decoded frames) for the status readout.
  function onStall() { if (state === 'playing') { stalls++; lastStallAt = Date.now(); } }
  video.addEventListener('waiting', onStall);
  video.addEventListener('stalled', onStall);
  loadCandidate();

  function fail(msg) { failMessage = msg; generation++; setState('failed'); }

  // ── Timing ──────────────────────────────────────────────────────────────
  function evaluate() {
    if (!ready) return;
    syncStart(0.5);
  }

  function setRate(r) {
    try { if (video.playbackRate !== r) video.playbackRate = r; } catch (e) { /* unsupported */ }
  }

  function showPicture(on) {
    video.style.visibility = on ? 'visible' : 'hidden';
    video.muted = !on;
  }

  /** Probe start: see the module comment. */
  function syncStart(lead, attempt) {
    attempt = attempt || 0;
    generation++;
    var gen = generation;
    video.pause();
    if (guard.rateWorks !== false) setRate(1);
    syncPlayAt = null;
    lead = Math.max(lead, keyGap + 1);

    var t = now();
    var target = C.loopPosition(schedule(t), t + lead * 1000, duration);
    if (duration - target < 2) target = 0;         // too close to the end: start the next repeat
    setState('starting');
    startingSince = Date.now();
    showPicture(false);
    var beforeSeek = 0, seekingWhilePlaying = false;
    var onSeeked = function () {
      video.removeEventListener('seeked', onSeeked);
      ourSeek = false;
      if (gen !== generation) return;
      // Did the seek take? Some TVs ignore seeks while paused: currentTime then stays exactly where it
      // was. (A seek that worked moves it — even on a TV that misreports where it landed.) Poll briefly,
      // since currentTime can update a little after 'seeked'.
      if (seekingWhilePlaying || Math.abs(C.loopDiff(target, beforeSeek, duration)) < 0.5) { probe(gen, landed); return; }
      var t0 = Date.now();
      var iv = setInterval(function () {
        if (gen !== generation) { clearInterval(iv); return; }
        if (Math.abs(video.currentTime - beforeSeek) > 0.05) { clearInterval(iv); probe(gen, landed); return; }
        if (Date.now() - t0 < 1200) return;
        clearInterval(iv);
        // Ignored. Don't learn anything from it: retry, seeking while playing from now on.
        lastSeek = { asked: target, landed: video.currentTime, wait: 0, failed: true };
        seekFailures++;
        if (!settings.seekWhilePlaying()) settings.setSeekWhilePlaying(true);
        if (attempt < 2) syncStart(lead, attempt + 1);
        else probe(gen, landed);         // out of retries: carry on from wherever it is
      }, 40);
    };
    function landed(truePos) {
      if (!video.paused) { video.pause(); truePos = video.currentTime; }   // make sure it holds still
      var tn = now();
      var ahead = C.loopDiff(truePos, C.loopPosition(schedule(tn), tn, duration), duration);
      lastSeek = { asked: target, landed: truePos, wait: ahead };
      var playIn = ahead * 1000 - playLatencyMs;
      if (playIn < 30) {
        // Really started behind the target (keyframe snapping): remember how far back, up to the cap,
        // and aim further ahead this time.
        var back = C.loopDiff(target, truePos, duration);
        if (back > keyGap) { keyGap = Math.min(KEYGAP_MAX, back); settings.setKeyGap(keyGap); }
        if (lead < MAX_LEAD) syncStart(Math.min(MAX_LEAD, Math.max(lead * 2, keyGap + 1.5) + Math.max(0, -ahead)), attempt);
        else startPlayback(gen);       // can't land ahead; play and let the controller cope
        return;
      }
      syncPlayAt = Date.now() + playIn;
      setTimeout(function () { startPlayback(gen); }, playIn);
    }
    function doSeek() {
      if (gen !== generation) return;
      seekingWhilePlaying = !video.paused;
      beforeSeek = video.currentTime;
      video.addEventListener('seeked', onSeeked);
      ourSeek = true;
      video.currentTime = target;
    }
    if (settings.seekWhilePlaying()) {
      // This TV ignores seeks while paused: start it (hidden, muted), then seek once it's moving.
      var p = video.play();
      if (p && p.catch) p.catch(function () {});
      var t0 = Date.now(), last = video.currentTime;
      var iv = setInterval(function () {
        if (gen !== generation) { clearInterval(iv); return; }
        var c = video.currentTime;
        if ((!video.paused && c > last + 0.001) || Date.now() - t0 > 2500) { clearInterval(iv); doSeek(); }
        last = c;
      }, 40);
    } else {
      doSeek();
    }
  }


  /**
   * Play (muted, hidden) until the position genuinely advances, then pause and
   * report the true position. The first time, also test speed changes here,
   * where a misbehaving TV can't be seen or heard.
   */
  function probe(gen, done) {
    var foreignSeek = false;
    var onSeeking = function () { if (!ourSeek) foreignSeek = true; };
    video.addEventListener('seeking', onSeeking);
    if (video.paused) {                  // (already playing when this TV seeks while playing)
      var p = video.play();
      if (p && p.catch) p.catch(function () {});
    }
    var t0 = Date.now(), last = null, advanced = 0, phase = 'run', rateT0 = 0, prev = 0, wentBack = false;
    var iv = setInterval(function () {
      if (gen !== generation) { cleanup(); return; }
      var c = video.currentTime;
      if (phase === 'run') {
        if (!video.paused && last !== null && c > last + 0.001 && c - last < 1) advanced++;
        last = c;
        if (advanced >= 2) {
          if (guard.rateWorks === null && !rateProbed) {
            rateProbed = true; phase = 'rate'; rateT0 = Date.now(); prev = c; foreignSeek = false;
            setRate(1.03);
          } else finish();
        } else if (Date.now() - t0 > 6000) finish();
      } else {
        if (c < prev - 0.2) wentBack = true;
        prev = c;
        if (Date.now() - rateT0 >= 500) {
          if (wentBack || foreignSeek || Math.abs(video.playbackRate - 1.03) > 0.001) {
            guard.disableRate();
            settings.setRateWorks(false);
          }
          try { video.playbackRate = 1; } catch (e) { /* ignore */ }
          finish();
        }
      }
    }, 40);
    function cleanup() { clearInterval(iv); video.removeEventListener('seeking', onSeeking); }
    function finish() {
      cleanup();
      video.pause();
      setTimeout(function () { if (gen === generation) done(video.currentTime); }, 60);
    }
  }

  function startPlayback(gen) {
    if (gen !== generation) return;
    showPicture(true);
    var p = video.play();
    if (p && p.catch) p.catch(function (e) {
      if (gen === generation && e && e.name !== 'AbortError') fail('Playback was blocked: ' + e.message);
    });
    pausedAt = null;
    syncPlayAt = null;
    guard.restart(Date.now());
    lastDriftCheck = Date.now();
    setState('playing');
  }

  function checkDrift() {
    if (video.paused || video.seeking || video.readyState < 3) return;
    var t = now();
    var drift = C.loopDiff(video.currentTime, C.loopPosition(schedule(t), t, duration), duration);
    lastDrift = drift;
    var a = guard.update(drift, Date.now());
    if (a.startError !== undefined && Math.abs(a.startError) < 2) {
      // Started late (negative error) ⇒ press play earlier next time.
      playLatencyMs = Math.max(0, Math.min(1500, playLatencyMs - a.startError * 1000 * 0.8));
      settings.setPlayLatencyMs(playLatencyMs);
    }
    if (guard.rateWorks !== null && guard.rateWorks !== settings.rateWorks()) settings.setRateWorks(guard.rateWorks);
    if (a.kind === 'rate' && (guard.rateWorks !== false || a.rate === 1)) setRate(a.rate);
    else if (a.kind === 'resync') syncStart(0.5);
  }

  function tick() {
    var t = now();
    if (state === 'starting') {
      // Watchdog: a seek that never completes (or a very long hold) shouldn't strand us.
      var due = syncPlayAt !== null ? syncPlayAt : startingSince;
      if (Date.now() - due > 12000) syncStart(0.5);
    } else if (state === 'playing') {
      if (Date.now() - lastDriftCheck >= 1000) { lastDriftCheck = Date.now(); checkDrift(); }
    }
    render(t);
    if (!rafOn) frame();
  }
  setInterval(tick, 100);

  function setState(s) {
    state = s;
    // Keep the screensaver away whenever the movie itself isn't playing.
    var idle = s === 'paused' || s === 'loading' || s === 'failed';
    if (idle) { var p = keepawake.play(); if (p && p.catch) p.catch(function () {}); }
    else keepawake.pause();
    render();
  }

  // Coming back to the app (webOS relaunch or visibility): resync unless deliberately paused.
  function resume() { if (state !== 'paused' && state !== 'failed') evaluate(); }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) resume(); });
  document.addEventListener('webOSRelaunch', resume);

  // ── Corner clock, fireworks, midnights around the world ─────────────────
  var lastCelebrationCheck = null, rafOn = false, clockText = '', toastTimer = null;
  var PRECISE_BEFORE = 300, PRECISE_AFTER = 60;     // s around the countdown with tenths shown

  function cells(str) {
    return str.split('').map(function (ch) {
      return (ch >= '0' && ch <= '9') ? '<span class="c">' + ch + '</span>' : '<span class="p">' + ch + '</span>';
    }).join('');
  }

  /** Whether the clock should show tenths right now (the last 5 minutes before the countdown). */
  function precise(t) {
    if (!ready) return false;
    var toTarget = (schedule(t).target - t) / 1000;
    return toTarget <= PRECISE_BEFORE && toTarget >= -PRECISE_AFTER;
  }

  function renderCornerClock(t) {
    cornerClock.hidden = !settings.cornerClock() || state === 'loading' || state === 'failed';
    if (cornerClock.hidden) return;
    // Hours and minutes until the last 5 minutes; then seconds and tenths.
    var exact = precise(t);
    var p = parts(t), f = C.formatClock(p, settings.clock24(), !exact);
    var tenths = exact ? String(Math.floor(p.ms / 100)) : '';
    var key = f.hms + '|' + tenths + '|' + f.suffix;
    if (key !== clockText) {
      clockText = key;
      ccTime.innerHTML = cells(f.hms) +
        (tenths ? '<span class="t">' + cells('.' + tenths) + '</span>' : '') +
        (f.suffix ? '<span class="ap">' + f.suffix + '</span>' : '');
    }
    var next = settings.worldMidnights() ? C.nextWorldMidnight(t, homeOffsetAt(t)) : null;
    var line = next ? 'next: midnight in ' + next.zone.name + ' in ' + C.formatTimecode((next.atMs - t) / 1000, 0) : '';
    if (ccNext.textContent !== line) ccNext.textContent = line;
  }

  /** Where rockets leave from: the clock if it's showing, else the bottom right corner. */
  function launchPoint() {
    if (!cornerClock.hidden) {
      var r = ccTime.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height * 0.2 };
    }
    return { x: window.innerWidth * 0.82, y: window.innerHeight * 0.95 };
  }

  function showToast(text) {
    toast.textContent = text;
    toast.className = 'on';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.className = ''; }, 9000);
  }

  /** Your countdown: the big show. */
  function celebrateHome() {
    if (settings.cornerClock()) showToast('Happy New Year!');
    if (settings.fireworks()) fireworks.show(launchPoint(), true);
  }

  /** Another place's midnight: a small burst and its name. */
  function celebrateWorld(name) {
    if (!settings.cornerClock() && !settings.fireworks()) return;
    if (settings.cornerClock()) showToast('Happy New Year, ' + name + '!');
    if (settings.fireworks()) fireworks.show(launchPoint(), false);
  }

  function checkCelebrations(t) {
    var prev = lastCelebrationCheck;
    lastCelebrationCheck = t;
    if (prev === null || !ready || t - prev > 5000 || t <= prev) return;   // skip on wake-up or clock changes
    var s = schedule(t);
    if (prev < s.target && s.target <= t) celebrateHome();
    if (!settings.worldMidnights()) return;
    C.dueCelebrations(prev, t).forEach(function (ev) {
      if (ev.zone.offsetMin !== homeOffsetAt(ev.atMs)) celebrateWorld(ev.zone.name);
    });
  }

  /** Every frame while tenths are showing (so they're current), else from tick(). */
  function frame() {
    rafOn = false;
    var t = now();
    checkCelebrations(t);
    renderCornerClock(t);
    if (settings.cornerClock() && precise(t)) { rafOn = true; window.requestAnimationFrame(frame); }
  }

  // ── Controls ────────────────────────────────────────────────────────────
  function togglePlayPause() {
    var t = Date.now();
    if (t - lastToggle < 350) return;     // OK can arrive as both keydown and click
    lastToggle = t;
    if (state === 'playing' || state === 'starting') {
      generation++;
      video.pause();
      if (guard.rateWorks !== false) setRate(1);
      showPicture(true);
      pausedAt = Date.now();
      setState('paused');
    } else if (state === 'paused') {
      evaluate();                          // jump to where the movie should be now
    }
  }

  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if (editingAnchor) {
      if (is(k, KEY.ok)) { commitAnchor(); e.preventDefault(); }
      else if (is(k, KEY.back)) { cancelAnchor(); e.preventDefault(); }
      return;                              // let the text field have everything else
    }
    if (menuOpen) { menuKey(k); e.preventDefault(); return; }

    if (is(k, KEY.ok) || is(k, KEY.toggle)) togglePlayPause();
    else if (is(k, KEY.play)) { if (state === 'paused') togglePlayPause(); }
    else if (is(k, KEY.pause)) { if (state === 'playing' || state === 'starting') togglePlayPause(); }
    else if (is(k, KEY.up) || is(k, KEY.blue)) { overlay = !overlay; render(); }
    else if (is(k, KEY.down) || is(k, KEY.red)) openMenu();
    else if (is(k, KEY.back)) { overlay = false; render(); }
    else return;
    e.preventDefault();
  });

  // Magic Remote pointer: a click on the picture toggles play/pause; clicks in the menu pick items.
  document.addEventListener('click', function (e) {
    if (menuOpen) {
      var li = e.target.closest ? e.target.closest('li') : null;
      if (li && li.getAttribute('data-i') !== null) { menuIndex = +li.getAttribute('data-i'); activate(); }
      else if (!menuEl.contains(e.target)) closeMenu();
      return;
    }
    togglePlayPause();
  });

  // ── Settings menu ──────────────────────────────────────────────────────
  function items() {
    var list = [];
    [1, 3, 10].forEach(function (m) {
      list.push({ label: 'Test: countdown in ' + m + ' min', act: function () {
        settings.setCustomTarget(now() + m * 60000); closeMenu(); targetChanged();
      } });
    });
    list.push({ label: 'Rehearsal: countdown at', value: tod(rehearsalTod) + '  ◀▶',
      left: function () { rehearsalTod = (rehearsalTod + 86400 - 900) % 86400; },
      right: function () { rehearsalTod = (rehearsalTod + 900) % 86400; },
      act: function () {
        settings.setCustomTarget(C.nextOccurrence(rehearsalTod, now(), settings.anchor(), duration, settings.homeOffsetMin()));
        closeMenu(); targetChanged();
      } });
    if (settings.customTarget() !== null) {
      list.push({ label: 'Back to midnight', act: function () {
        settings.setCustomTarget(null); closeMenu(); targetChanged();
      } });
    }
    list.push({ label: 'Anchor (OK to type it)', value: C.formatTimecode(settings.anchor(), 2) + '  ◀▶',
      left: function () { adjustAnchor(-0.1); }, right: function () { adjustAnchor(0.1); },
      act: editAnchor });
    if (!settings.anchorIsDefault()) {
      list.push({ label: 'Reset anchor to built-in (' + C.formatTimecode(C.parseTimecode(C.DEFAULT_ANCHOR), 2) + ')',
        act: function () { settings.resetAnchor(); targetChanged(); } });
    }
    list.push({ label: 'Clock adjust (\u25C0\u25B6 1 s, OK resets)', value: fmtAdjust(settings.clockAdjustMs()) + '  \u25C0\u25B6',
      left: function () { adjustClock(-1000); }, right: function () { adjustClock(1000); },
      act: function () { adjustClock(-settings.clockAdjustMs()); } });
    list.push({ label: 'Corner clock', value: settings.cornerClock() ? 'on' : 'off',
      act: function () { settings.setCornerClock(!settings.cornerClock()); clockText = ''; } });
    list.push({ label: 'Clock format', value: settings.clock24() ? '24-hour' : '12-hour',
      act: function () { settings.setClock24(!settings.clock24()); clockText = ''; } });
    list.push({ label: 'Fireworks at the countdown', value: settings.fireworks() ? 'on' : 'off',
      act: function () { settings.setFireworks(!settings.fireworks()); } });
    var tz = settings.timeZone();
    list.push({ label: 'Time zone (\u25C0\u25B6)', value: (tz ? tz.name + ', ' + C.offsetLabel(tz.offsetMin)
        : 'TV setting, ' + C.offsetLabel(C.localOffsetMin(now()))) + '  \u25C0\u25B6',
      left: function () { stepZone(-1); }, right: function () { stepZone(1); }, act: function () { stepZone(1); } });
    list.push({ label: 'Midnights around the world', value: settings.worldMidnights() ? 'on' : 'off',
      act: function () { settings.setWorldMidnights(!settings.worldMidnights()); } });
    list.push({ label: 'Preview: fireworks', act: function () { closeMenu(); celebrateHome(); } });
    list.push({ label: 'Preview: a midnight elsewhere', act: function () {
      closeMenu(); var n = C.nextWorldMidnight(now(), homeOffsetAt(now())); celebrateWorld(n ? n.zone.name : 'Tokyo');
    } });
    list.push({ label: 'Speed correction', value: guard.rateWorks === false ? 'off' : guard.rateWorks ? 'on' : 'testing',
      act: function () {
        if (guard.rateWorks === false) { guard.rateWorks = null; settings.setRateWorks(null); rateProbed = false; }
        else { setRate(1); guard.disableRate(); settings.setRateWorks(false); }
      } });
    list.push({ label: 'Correct TV clock from internet time', value: settings.clockCorrection() ? 'on' : 'off',
      act: function () { settings.setClockCorrection(!settings.clockCorrection()); } });
    list.push({ label: 'Re-check clock', act: function () { checkClock(); overlay = true; closeMenu(); } });
    list.push({ label: 'Close', act: closeMenu });
    return list;
  }

  function tod(secs) {
    var h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60);
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  function openMenu() { menuOpen = true; menuIndex = 0; renderMenu(); }
  function closeMenu() { menuOpen = false; cancelAnchor(); renderMenu(); }

  function menuKey(k) {
    var list = items();
    if (is(k, KEY.up)) menuIndex = (menuIndex + list.length - 1) % list.length;
    else if (is(k, KEY.down)) menuIndex = (menuIndex + 1) % list.length;
    else if (is(k, KEY.left)) { if (list[menuIndex].left) list[menuIndex].left(); }
    else if (is(k, KEY.right)) { if (list[menuIndex].right) list[menuIndex].right(); }
    else if (is(k, KEY.ok)) { activate(); return; }
    else if (is(k, KEY.back) || is(k, KEY.red)) { closeMenu(); return; }
    renderMenu();
  }

  function activate() {
    var list = items();
    var item = list[Math.min(menuIndex, list.length - 1)];
    if (item && item.act) item.act();
    renderMenu();
  }

  /** ◀▶ through: TV setting, then the zones east to west. */
  function stepZone(dir) {
    var ids = [null].concat(C.ZONES.map(function (z) { return z.id; }));
    var cur = settings.timeZone(), i = ids.indexOf(cur ? cur.id : null);
    settings.setTimeZone(ids[(i + dir + ids.length) % ids.length]);
    clockText = '';
    lastCelebrationCheck = null;      // the target moved: don't celebrate the jump
    targetChanged();
  }

  function fmtAdjust(ms) {
    if (ms === 0) return 'none';
    return (ms > 0 ? '+' : '\u2212') + (Math.abs(ms) / 1000).toFixed(Math.abs(ms) % 1000 ? 1 : 0) + ' s';
  }

  function adjustClock(deltaMs) {
    settings.setClockAdjustMs(settings.clockAdjustMs() + deltaMs);
    targetChanged();     // paused: just redraw the clock; playing: re-sync to the adjusted time
  }

  function adjustAnchor(delta) {
    // Larger anchor ⇒ that frame is reached sooner ⇒ the shout happens EARLIER.
    settings.setAnchor(settings.anchor() + delta);
    // While playing, the drift check absorbs this smoothly instead of jumping.
    if (state !== 'playing') targetChanged();
  }

  function editAnchor() {
    editingAnchor = true;
    anchorInput.hidden = false;
    anchorInput.value = C.formatTimecode(settings.anchor(), 2);
    anchorInput.focus();
  }
  function commitAnchor() {
    var a = C.parseTimecode(anchorInput.value);
    if (a !== null) { settings.setAnchor(a); targetChanged(); }
    cancelAnchor();
    renderMenu();
  }
  function cancelAnchor() {
    editingAnchor = false;
    anchorInput.hidden = true;
    anchorInput.blur();
  }

  function targetChanged() { if (state === 'paused') render(); else evaluate(); }

  // ── Clock check ─────────────────────────────────────────────────────────
  function checkClock() {
    if (clock.status === 'checking') return;
    clock.status = 'checking';
    var samples = [], si = 0, got = 0;
    function next() {
      if (got >= 5 || si >= C.TIME_SOURCES.length) return done();
      var src = C.TIME_SOURCES[si];
      var xhr = new XMLHttpRequest();
      var t0 = Date.now();
      xhr.open('GET', src.url, true);
      xhr.timeout = 3000;
      xhr.onload = function () {
        var t1 = Date.now();
        var r = xhr.status === 200 ? src.parse(xhr.responseText) : null;
        if (r) { samples.push(C.clockSample(t0, t1, r.ms, r.resolution)); clock.source = src.name; got++; }
        else si++;
        setTimeout(next, 150);
      };
      xhr.onerror = xhr.ontimeout = function () { si++; setTimeout(next, 150); };
      xhr.send();
    }
    function done() {
      clock.sample = C.bestSample(samples);
      clock.status = clock.sample ? 'ok' : 'failed';
      render();
    }
    next();
  }
  if (params.noClockCheck === undefined) checkClock(); else clock.status = 'skipped';

  // ── Rendering ───────────────────────────────────────────────────────────
  function clockStr(ms, withDay) {
    var d = parts(ms), f = C.formatClock(d, settings.clock24());
    var suffix = f.suffix ? ' ' + f.suffix : '';
    if (!withDay) return f.hms + '.' + Math.floor(d.ms / 100) + suffix;
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.wd] + ' ' + d.d + ' ' +
      ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.mo] + ' ' + f.hms + suffix;
  }

  function clockLine() {
    if (clock.status === 'checking') return 'checking internet time…';
    if (clock.status === 'skipped') return 'not checked';
    if (!clock.sample) return 'internet time unreachable (using TV clock)';
    var s = clock.sample;
    var applied = settings.clockCorrection() && C.shouldApply(s);
    return 'TV clock ' + (s.offset >= 0 ? 'behind by ' : 'ahead by ') + (Math.abs(s.offset) / 1000).toFixed(3) +
      ' s (±' + (s.uncertainty / 1000).toFixed(3) + ', ' + clock.source + ')' + (applied ? ' — corrected' : '');
  }

  function render(t) {
    if (t === undefined) t = now();
    var playingish = state === 'starting' || state === 'playing' || state === 'paused';
    card.hidden = playingish;
    pauseEl.hidden = !(state === 'paused' || (state === 'starting' && syncPlayAt !== null && syncPlayAt - Date.now() > 1500));

    // A quiet corner note whenever this isn't the real thing yet.
    var notes = [];
    if (ready && schedule(t).custom) notes.push('TEST \u2014 countdown at ' + clockStr(schedule(t).target));
    banner.textContent = notes.join('  \u00B7  ');
    banner.hidden = !playingish || notes.length === 0;

    if (state === 'loading') {
      cardTitle.textContent = 'Loading…'; cardSub.textContent = ''; cardNote.textContent = '';
    } else if (state === 'starting') {
      if (syncPlayAt !== null) pauseEl.textContent = 'Syncing \u2014 resumes in ' +
        Math.max(0, Math.ceil((syncPlayAt - Date.now()) / 1000)) + ' s';
    } else if (state === 'paused') {
      pauseEl.textContent = 'Paused ' + C.formatTimecode((Date.now() - pausedAt) / 1000, 0) +
        ' — press OK to jump ahead and stay on time';
    } else if (state === 'failed') {
      cardTitle.textContent = 'Can’t play'; cardSub.textContent = ''; cardNote.textContent = failMessage;
    }

    // Paused: show the app's own clock to the second, to hold against a clock you trust.
    pauseClock.hidden = state !== 'paused';
    if (state === 'paused') {
      var pf = C.formatClock(parts(t), settings.clock24());
      pauseClockTime.innerHTML = pf.hms + (pf.suffix ? '<span class="ap">' + pf.suffix + '</span>' : '');
      var noteBits = [];
      var auto = autoCorrectionMs();
      noteBits.push(auto ? 'TV clock ' + (auto > 0 ? '+' : '\u2212') + (Math.abs(auto) / 1000).toFixed(2) +
        ' s from ' + clock.source : (clock.sample ? 'TV clock agrees with ' + clock.source : 'TV clock (not checked online)'));
      if (settings.clockAdjustMs()) noteBits.push('adjusted ' + fmtAdjust(settings.clockAdjustMs()));
      noteBits.push('wrong? \u25BC \u203A Clock adjust');
      pauseClockNote.textContent = noteBits.join('  \u00B7  ');
    }

    statusEl.hidden = !overlay;
    if (overlay) statusEl.textContent = statusText(t);
    if (menuOpen) menuInfo.textContent = menuInfoText(t);
  }

  function row(k, v) { while (k.length < 14) k += ' '; return k + v; }

  function statusText(t) {
    if (!ready) return 'loading…';
    var s = schedule(t), toTarget = (s.target - t) / 1000, should = C.loopPosition(s, t, duration);
    var rows = [
      row('now', clockStr(t)),
      row('countdown at', clockStr(s.target, true) + (s.custom ? '   TEST' : '   midnight')),
      row(toTarget >= 0 ? 'in' : 'past', C.formatTimecode(Math.abs(toTarget), 1)),
      row('repeat', 'length ' + C.formatTimecode(duration, 0) + ', this one started ' + clockStr(t - should * 1000)),
      row('anchor', C.formatTimecode(s.anchor, 2) + (settings.anchorIsDefault() ? '   built-in' : '   set on this TV')),
      row('should be at', C.formatTimecode(should, 2)),
      row('is at', C.formatTimecode(video.currentTime || 0, 2)),
      row('movie file', candidates[candidateIndex])
    ];
    if (state === 'playing' && lastDrift !== null) {
      rows.push(row('drift', (lastDrift >= 0 ? '+' : '') + lastDrift.toFixed(3) + ' s' +
        (guard.advise ? '   \u2190 press OK twice (pause, play) to re-sync exactly' : '')));
    }
    if (lastSeek) {
      rows.push(row('last seek', 'asked ' + C.formatTimecode(lastSeek.asked, 2) + ' \u2192 landed ' +
        C.formatTimecode(lastSeek.landed, 2) + (lastSeek.failed ? ', seek ignored — retried' : ', held ' + Math.max(0, lastSeek.wait).toFixed(1) + ' s')));
    }
    rows.push(row('speed', guard.rateWorks === false ? 'correction off' :
      (guard.rate === 1 ? '1.000' : guard.rate.toFixed(3)) + (guard.rateWorks ? '   correction on' : '   correction being tested')));
    rows.push(row('re-syncs', guard.resyncs + ' mid-play   start delay ' + Math.round(playLatencyMs) + ' ms   keyframe gap ' + keyGap.toFixed(1) + ' s'));
    rows.push(row('stalls', stalls + (lastStallAt ? '   last ' + clockStr(lastStallAt) : '') +
      '   ignored seeks ' + seekFailures + (settings.seekWhilePlaying() ? ' (now seeking while playing)' : '')));
    var zone = settings.timeZone();
    rows.push(row('time zone', zone ? zone.name + ' (' + C.offsetLabel(zone.offsetMin) + ')'
      : 'TV setting (' + C.offsetLabel(C.localOffsetMin(t)) + ')'));
    rows.push(row('clock', clockLine() + (settings.clockAdjustMs() ? '; adjusted ' + fmtAdjust(settings.clockAdjustMs()) : '')));
    rows.push(row('state', state));
    return rows.join('\n');
  }

  function menuInfoText(t) {
    if (!ready) return '';
    var s = schedule(t);
    return 'Countdown at ' + clockStr(s.target, true) + (s.custom ? ' (TEST)' : ' (midnight)') +
      '\nThe movie repeats; this repeat started ' + clockStr(t - C.loopPosition(s, t, duration) * 1000) +
      '\nAnchor ▶ = shout 0.1 s earlier, ◀ = later';
  }

  function renderMenu() {
    menuEl.hidden = !menuOpen;
    if (!menuOpen) return;
    var list = items();
    if (menuIndex >= list.length) menuIndex = list.length - 1;
    menuList.innerHTML = '';
    list.forEach(function (it, i) {
      var li = document.createElement('li');
      li.setAttribute('data-i', String(i));
      if (i === menuIndex) li.className = 'focus';
      li.textContent = it.label;
      if (it.value !== undefined) {
        var v = document.createElement('span');
        v.className = 'val';
        v.textContent = it.value;
        li.appendChild(v);
      }
      menuList.appendChild(li);
      if (i === menuIndex && li.scrollIntoView) { try { li.scrollIntoView({ block: 'nearest' }); } catch (e) { li.scrollIntoView(false); } }
    });
    menuInfo.textContent = menuInfoText(now());
  }

  // Test hook (harmless on the TV).
  window.__midnight = {
    state: function () { return state; },
    expected: function () { var t = now(); return C.loopPosition(schedule(t), t, duration); },
    guard: guard,
    keyGap: function () { return keyGap; },
    fireworks: fireworks,
    celebrate: function (name) { if (name) celebrateWorld(name); else celebrateHome(); },
    appNow: function () { return now(); },
    video: video, settings: settings, clock: clock
  };

  setState('loading');
})();

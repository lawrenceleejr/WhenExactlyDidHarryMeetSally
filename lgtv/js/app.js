/*
 * Midnight Player for LG webOS.
 *
 * The movie plays on repeat, timed so that the repeat playing at midnight hits
 * the crowd's "Happy New Year!" exactly at 00:00:00.
 *
 * Every event — launch, play after pause, returning to the app, a changed
 * setting, the end of a repeat — is handled the same way: seek a little AHEAD
 * of where the movie should be, read back where the TV actually landed (TV
 * players often snap to a keyframe), hold that frame until the clock reaches
 * it, then press play. A drift guard (core.js) trims small errors and never
 * re-seeks in a loop.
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

  var state = 'loading', failMessage = '';
  var ready = false, duration = 0;
  var generation = 0;            // bumped on every pause/seek; stale callbacks check it
  var pausedAt = null, startingSince = 0, lastToggle = 0, lastDriftCheck = 0;
  var lastDrift = null;
  var isTV = /Web0S|webOS/i.test(navigator.userAgent);
  var guard = new C.DriftGuard(settings.rateWorks(isTV));
  var playLatencyMs = settings.playLatencyMs();   // learned: how late play() starts on this TV
  var lastSeek = null, syncPlayAt = null, ourSeek = false;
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

  /**
   * Seek `lead` s ahead of where the movie should be, see where the TV really
   * landed, and start playback at the moment the clock reaches that frame.
   * If it landed behind (keyframe snapping), aim further ahead and try again.
   */
  function syncStart(lead) {
    generation++;
    var gen = generation;
    video.pause();
    if (guard.rateWorks !== false) setRate(1);
    syncPlayAt = null;

    var t = now();
    var target = C.loopPosition(schedule(t), t + lead * 1000, duration);
    setState('starting');
    startingSince = Date.now();
    var onSeeked = function () {
      video.removeEventListener('seeked', onSeeked);
      ourSeek = false;
      if (gen !== generation) return;
      var landed = video.currentTime;
      var tn = now();
      var ahead = C.loopDiff(landed, C.loopPosition(schedule(tn), tn, duration), duration);
      lastSeek = { asked: target, landed: landed, wait: ahead };
      var playIn = ahead * 1000 - playLatencyMs;
      if (playIn < 10) {
        if (lead < MAX_LEAD) syncStart(Math.min(MAX_LEAD, lead * 2 + Math.max(0, -ahead) + 1));
        else startPlayback(gen);        // can't land ahead; play and let the guard cope
        return;
      }
      syncPlayAt = Date.now() + playIn;
      setTimeout(function () { startPlayback(gen); }, playIn);
    };
    video.addEventListener('seeked', onSeeked);
    ourSeek = true;
    video.currentTime = target;
  }

  function startPlayback(gen) {
    if (gen !== generation) return;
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
    if (guard.rateWorks !== null && guard.rateWorks !== settings.rateWorks(isTV)) settings.setRateWorks(guard.rateWorks);
    if (a.kind === 'rate') setRate(a.rate);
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

  // ── Controls ────────────────────────────────────────────────────────────
  function togglePlayPause() {
    var t = Date.now();
    if (t - lastToggle < 350) return;     // OK can arrive as both keydown and click
    lastToggle = t;
    if (state === 'playing' || state === 'starting') {
      generation++;
      video.pause();
      if (guard.rateWorks !== false) setRate(1);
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
        settings.setCustomTarget(C.nextOccurrence(rehearsalTod, now(), settings.anchor(), duration));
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
    list.push({ label: 'Gentle speed corrections', value: guard.rateWorks === false ? 'off' : guard.rateWorks ? 'on' : 'trying',
      act: function () {
        if (guard.rateWorks === false) { guard.rateWorks = null; settings.setRateWorks(null); }
        else { guard.disableRate(); settings.setRateWorks(false); setRate(1); }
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
    var d = new Date(ms);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    var s = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    if (!withDay) return s + '.' + Math.floor(d.getMilliseconds() / 100);
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + d.getDate() + ' ' +
      ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + ' ' + s;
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
      var d = new Date(t);
      var two = function (n) { return (n < 10 ? '0' : '') + n; };
      pauseClockTime.textContent = two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
      var parts = [];
      var auto = autoCorrectionMs();
      parts.push(auto ? 'TV clock ' + (auto > 0 ? '+' : '\u2212') + (Math.abs(auto) / 1000).toFixed(2) +
        ' s from ' + clock.source : (clock.sample ? 'TV clock agrees with ' + clock.source : 'TV clock (not checked online)'));
      if (settings.clockAdjustMs()) parts.push('adjusted ' + fmtAdjust(settings.clockAdjustMs()));
      parts.push('wrong? \u25BC \u203A Clock adjust');
      pauseClockNote.textContent = parts.join('  \u00B7  ');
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
        (guard.nudge ? '   correcting (speed ' + guard.nudge.rate + ')' : '')));
    }
    if (lastSeek) {
      rows.push(row('last seek', 'asked ' + C.formatTimecode(lastSeek.asked, 2) + ' \u2192 landed ' +
        C.formatTimecode(lastSeek.landed, 2) + ', held ' + Math.max(0, lastSeek.wait).toFixed(1) + ' s'));
    }
    rows.push(row('speed nudges', guard.rateWorks === null ? 'untested' : guard.rateWorks ? 'on (they work here)' : 'off'));
    rows.push(row('re-syncs', guard.resyncs + '   start delay ' + Math.round(playLatencyMs) + ' ms'));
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
    });
    menuInfo.textContent = menuInfoText(now());
  }

  // Test hook (harmless on the TV).
  window.__midnight = {
    state: function () { return state; },
    expected: function () { var t = now(); return C.loopPosition(schedule(t), t, duration); },
    guard: guard,
    video: video, settings: settings, clock: clock
  };

  setState('loading');
})();

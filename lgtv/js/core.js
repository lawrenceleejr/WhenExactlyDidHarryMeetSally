/*
 * Midnight Player timing core — pure functions, no DOM.
 *
 *   position(now) = anchor − (target − now)
 *
 * The movie plays on repeat, so the position wraps modulo its duration: the
 * repeat that happens to be playing at the target shows the anchor exactly then.
 *
 * Times on the wall clock are epoch milliseconds; positions in the movie are
 * seconds. Written in plain ES2015 (no modules, no ?. / ??) so it runs on
 * older webOS TVs, and exported for Node so it can be unit-tested.
 */
(function (root) {
  'use strict';

  // ── Timecodes ────────────────────────────────────────────────────────────

  /** "1:26:13.42" / "26:13" / "42.5" → seconds, or null. */
  function parseTimecode(text) {
    var parts = String(text).trim().split(':');
    if (parts.length < 1 || parts.length > 3) return null;
    var total = 0;
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      var isLast = i === parts.length - 1;
      if (!/^\d+(\.\d+)?$/.test(p)) return null;
      var v = parseFloat(p);
      if (!isLast && p.indexOf('.') >= 0) return null;   // only seconds may be fractional
      if (i > 0 && v >= 60) return null;
      total = total * 60 + v;
    }
    return total;
  }

  /** seconds → "1:26:13.4" (hours only when non-zero). */
  function formatTimecode(seconds, decimals) {
    if (decimals === undefined) decimals = 1;
    var sign = seconds < 0 ? '−' : '';
    var k = Math.pow(10, decimals);
    var s = Math.round(Math.abs(seconds) * k) / k;
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s - h * 3600 - m * 60;
    var ss = sec.toFixed(decimals);
    var width = decimals > 0 ? 3 + decimals : 2;
    while (ss.length < width) ss = '0' + ss;
    if (h > 0) return sign + h + ':' + (m < 10 ? '0' : '') + m + ':' + ss;
    return sign + m + ':' + ss;
  }

  /** "21:00" or "21:00:30" (a time of day) → seconds into the day, or null. */
  function parseTimeOfDay(text) {
    var parts = String(text).trim().split(':');
    if (parts.length === 2) parts.push('00');
    if (parts.length !== 3) return null;
    var v = parseTimecode(parts.join(':'));
    if (v === null || v >= 86400 || parseInt(parts[0], 10) > 23) return null;
    return v;
  }

  // ── Schedule ─────────────────────────────────────────────────────────────

  /** A schedule is { target: epochMs, anchor: seconds }. */
  function position(schedule, nowMs) {
    return schedule.anchor - (schedule.target - nowMs) / 1000;
  }

  function movieStart(schedule) {
    return schedule.target - schedule.anchor * 1000;
  }

  /** { kind: 'before', wait } | { kind: 'during', position } | { kind: 'after' } */
  function phase(schedule, nowMs, duration) {
    var p = position(schedule, nowMs);
    if (p < 0) return { kind: 'before', wait: -p };
    if (p >= duration) return { kind: 'after' };
    return { kind: 'during', position: p };
  }

  /** Looping: where the movie should be, wrapped into [0, duration). */
  function loopPosition(schedule, nowMs, duration) {
    var p = position(schedule, nowMs) % duration;
    return p < 0 ? p + duration : p;
  }

  /** Shortest signed difference a − b between two positions on a loop. */
  function loopDiff(a, b, duration) {
    var d = (a - b) % duration;
    if (d > duration / 2) d -= duration;
    if (d < -duration / 2) d += duration;
    return d;
  }

  // ── Time zones ──────────────────────────────────────────────────────────
  //
  // Offsets (minutes east of UTC) in force on New Year's night, southern-hemisphere
  // summer time included. Nobody changes clocks around New Year, so this table is
  // exact for the night that matters (and for any date December–February), and it
  // doesn't depend on the TV's browser having time-zone data. East to west.
  var ZONES = [
    ['kiritimati', 'Kiritimati', 840], ['chatham', 'Chatham Islands', 825], ['auckland', 'Auckland', 780],
    ['suva', 'Fiji', 720], ['sydney', 'Sydney', 660], ['adelaide', 'Adelaide', 630],
    ['brisbane', 'Brisbane', 600], ['darwin', 'Darwin', 570], ['tokyo', 'Tokyo', 540],
    ['beijing', 'Beijing', 480], ['bangkok', 'Bangkok', 420], ['yangon', 'Yangon', 390],
    ['dhaka', 'Dhaka', 360], ['kathmandu', 'Kathmandu', 345], ['delhi', 'New Delhi', 330],
    ['karachi', 'Karachi', 300], ['kabul', 'Kabul', 270], ['dubai', 'Dubai', 240],
    ['tehran', 'Tehran', 210], ['moscow', 'Moscow', 180], ['cairo', 'Cairo', 120],
    ['paris', 'Paris', 60], ['london', 'London', 0], ['azores', 'the Azores', -60],
    ['noronha', 'Fernando de Noronha', -120], ['rio', 'Rio de Janeiro', -180], ['stjohns', 'St. John\u2019s', -210],
    ['halifax', 'Halifax', -240], ['newyork', 'New York', -300], ['chicago', 'Chicago', -360],
    ['denver', 'Denver', -420], ['losangeles', 'Los Angeles', -480], ['anchorage', 'Anchorage', -540],
    ['marquesas', 'the Marquesas', -570], ['honolulu', 'Honolulu', -600], ['pagopago', 'Pago Pago', -660],
    ['baker', 'Baker Island', -720]
  ].map(function (z) { return { id: z[0], name: z[1], offsetMin: z[2] }; });

  function zoneById(id) {
    for (var i = 0; i < ZONES.length; i++) if (ZONES[i].id === id) return ZONES[i];
    return null;
  }

  /** "UTC+05:45" style label for an offset in minutes. */
  function offsetLabel(min) {
    var a = Math.abs(min), h = Math.floor(a / 60), m = a % 60;
    return 'UTC' + (min < 0 ? '\u2212' : '+') + (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  /** The TV's own offset at a given instant (minutes east of UTC). */
  function localOffsetMin(atMs) { return -new Date(atMs).getTimezoneOffset(); }

  /**
   * Calendar parts of an instant, in a fixed offset (minutes) or, with null,
   * the TV's local time zone.
   */
  function zonedParts(ms, offsetMin) {
    if (offsetMin === null || offsetMin === undefined) {
      var l = new Date(ms);
      return { y: l.getFullYear(), mo: l.getMonth(), d: l.getDate(), wd: l.getDay(),
               h: l.getHours(), mi: l.getMinutes(), s: l.getSeconds(), ms: l.getMilliseconds() };
    }
    var u = new Date(ms + offsetMin * 60000);
    return { y: u.getUTCFullYear(), mo: u.getUTCMonth(), d: u.getUTCDate(), wd: u.getUTCDay(),
             h: u.getUTCHours(), mi: u.getUTCMinutes(), s: u.getUTCSeconds(), ms: u.getUTCMilliseconds() };
  }

  /**
   * Time of day for display: { hms: "11:59:58" or "23:59:58", suffix: "pm" or "" }.
   * 12-hour: no leading zero, 12 for midnight and noon. noSeconds: "11:59".
   */
  function formatClock(p, use24, noSeconds) {
    function two(n) { return (n < 10 ? '0' : '') + n; }
    var tail = ':' + two(p.mi) + (noSeconds ? '' : ':' + two(p.s));
    if (use24) return { hms: two(p.h) + tail, suffix: '' };
    return { hms: (p.h % 12 || 12) + tail, suffix: p.h < 12 ? 'am' : 'pm' };
  }

  /** Midnight starting the day that contains `ms`, in an offset (or TV-local with null). */
  function startOfDay(ms, offsetMin) {
    if (offsetMin === null || offsetMin === undefined) {
      var d = new Date(ms);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    var shifted = ms + offsetMin * 60000;
    return shifted - (((shifted % 86400000) + 86400000) % 86400000) - offsetMin * 60000;
  }

  function addDays(ms, n, offsetMin) {
    if (offsetMin === null || offsetMin === undefined) {
      var d = new Date(ms);
      d.setDate(d.getDate() + n);
      return d.getTime();
    }
    return ms + n * 86400000;
  }

  /**
   * The midnight to aim for when looping: the nearest one, so the loop's phase
   * never changes during the party (it switches to the next night at noon).
   * offsetMin: a fixed time zone, or null/undefined for the TV's own.
   */
  function nearestMidnight(nowMs, offsetMin) {
    var today = startOfDay(nowMs, offsetMin);
    return zonedParts(nowMs, offsetMin).h >= 12 ? addDays(today, 1, offsetMin) : today;
  }

  // ── Midnight around the world ───────────────────────────────────────────

  /** Every zone's New Year's midnight within [fromMs, toMs], earliest first. */
  function worldMidnights(fromMs, toMs) {
    var y0 = new Date(fromMs).getUTCFullYear(), out = [];
    for (var y = y0 - 1; y <= y0 + 2; y++) {
      for (var i = 0; i < ZONES.length; i++) {
        var at = Date.UTC(y, 0, 1) - ZONES[i].offsetMin * 60000;
        if (at >= fromMs && at <= toMs) out.push({ zone: ZONES[i], year: y, atMs: at });
      }
    }
    return out.sort(function (a, b) { return a.atMs - b.atMs; });
  }

  /** World midnights that passed in (prevMs, nowMs] — the ones to celebrate now. */
  function dueCelebrations(prevMs, nowMs) {
    if (!(nowMs > prevMs)) return [];
    return worldMidnights(prevMs + 1, nowMs);
  }

  /** The next world midnight after nowMs (within 36 h), skipping your own offset. */
  function nextWorldMidnight(nowMs, homeOffsetMin) {
    var list = worldMidnights(nowMs + 1, nowMs + 36 * 3600000);
    for (var i = 0; i < list.length; i++) if (list[i].zone.offsetMin !== homeOffsetMin) return list[i];
    return null;
  }

  /**
   * The local midnight to aim for: the one that just passed if the movie is
   * still running relative to it, otherwise the next one.
   */
  function nextMidnight(nowMs, anchor, duration) {
    return nextOccurrence(0, nowMs, anchor, duration);
  }

  /** Next occurrence of a time of day (keeping one still in its tail); offsetMin as nearestMidnight. */
  function nextOccurrence(secondsIntoDay, nowMs, anchor, duration, offsetMin) {
    var tailMs = Math.max(0, duration - anchor) * 1000;
    var at = startOfDay(nowMs, offsetMin) + Math.round(secondsIntoDay * 1000);
    if (offsetMin === null || offsetMin === undefined) {
      // TV-local: build it with Date so a DST change that day is respected.
      var d = new Date(startOfDay(nowMs, null));
      var whole = Math.floor(secondsIntoDay);
      d.setHours(Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60,
                 Math.round((secondsIntoDay - whole) * 1000));
      at = d.getTime();
    }
    if (nowMs < at + tailMs) return at;
    return addDays(at, 1, offsetMin);
  }

  // ── Drift correction ────────────────────────────────────────────────────

  var CORRECTION = { deadband: 0.06, jumpThreshold: 1.0, nudge: 0.05 };

  /** drift = actual − expected (s). → {kind:'none'} | {kind:'nudge', rate} | {kind:'jump'} */
  function correction(drift) {
    var m = Math.abs(drift);
    if (m < CORRECTION.deadband) return { kind: 'none' };
    if (m >= CORRECTION.jumpThreshold) return { kind: 'jump' };
    return { kind: 'nudge', rate: drift > 0 ? 1 - CORRECTION.nudge : 1 + CORRECTION.nudge };
  }

  // ── Drift controller ────────────────────────────────────────────────────
  //
  // Keeps playback locked to the clock WITHOUT seeking mid-scene:
  //   * speed follows the measured drift continuously (proportional control):
  //       rate = 1 − Kp·drift, capped at ±4 %, in 0.5 % steps
  //     so a 0.2 s error is worked off in ~10 s, inaudibly (pitch is preserved);
  //   * it checks that speed changes really move the picture, and turns them off
  //     for good if they don't (the app also tests them safely at each start);
  //   * it seeks only in an emergency — 2 s off, persistently — and then at most
  //     once every 5 minutes (doubling). Everything else waits for the next
  //     natural re-sync point: a resume after pause, or the start of a repeat.
  //   * it ignores the first seconds after every (re)start and uses the median of
  //     the last 5 readings, so a noisy reading never triggers anything.

  var GUARD = {
    settleMs: 2500, deadband: 0.03, kp: 0.1, maxRate: 0.04, rateStep: 0.005,
    emergency: 2.0, emergencyReadings: 5, minEmergencyGapMs: 300000, maxEmergencyGapMs: 1800000,
    trialCorrection: 0.25, advise: 0.3
  };

  function median(xs) {
    var s = xs.slice().sort(function (a, b) { return a - b; });
    var n = s.length;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  }

  /** The speed to play at for a given drift (s, positive = ahead), or 1 inside the deadband. */
  function controlRate(drift) {
    if (Math.abs(drift) < GUARD.deadband) return 1;
    var r = 1 - GUARD.kp * drift;
    r = Math.max(1 - GUARD.maxRate, Math.min(1 + GUARD.maxRate, r));
    r = Math.round(r / GUARD.rateStep) * GUARD.rateStep;
    return Math.round(r * 1000) / 1000;
  }

  function DriftGuard(rateWorks) {
    this.rateWorks = rateWorks === undefined ? null : rateWorks;   // null = not proven yet
    this.gapMs = GUARD.minEmergencyGapMs;
    this.lastJumpMs = -Infinity;
    this.resyncs = 0;
    this.rate = 1;
    this.advise = false;
    this.restart(-Infinity);
  }

  /** Call whenever playback (re)starts. */
  DriftGuard.prototype.restart = function (nowMs) {
    this.history = [];
    this.settleUntil = nowMs + GUARD.settleMs;
    this.awaitingStartError = true;
    this.rate = 1;
    this.lastMs = null;
    this.trial = null;
  };

  /** Speed changes don't work on this player: stop using them, for good. */
  DriftGuard.prototype.disableRate = function () {
    this.rateWorks = false;
    this.rate = 1;
    this.trial = null;
  };

  /**
   * drift = actual − expected (s). Returns an action:
   *   {kind:'hold'}  {kind:'ok'}  {kind:'rate', rate}  {kind:'resync'}
   * plus startError (the first settled reading after a start) for latency learning.
   * After each call, .advise says whether a manual re-sync (pause/play) would help.
   */
  DriftGuard.prototype.update = function (drift, nowMs) {
    if (nowMs < this.settleUntil) return { kind: 'hold' };
    var self = this;
    var extra = this.awaitingStartError ? { startError: drift } : null;
    this.awaitingStartError = false;
    function act(o) { if (extra) o.startError = extra.startError; return o; }

    var dt = this.lastMs === null ? 0 : Math.min(5, (nowMs - this.lastMs) / 1000);
    this.lastMs = nowMs;

    this.history.push(drift);
    if (this.history.length > 5) this.history.shift();
    var d = median(this.history);
    var m = Math.abs(d);

    // Emergency only: far off, for long enough to be sure, and rarely.
    if (m >= GUARD.emergency && this.history.length >= GUARD.emergencyReadings &&
        nowMs - this.lastJumpMs >= this.gapMs) {
      this.gapMs = nowMs - this.lastJumpMs < 3 * this.gapMs
        ? Math.min(this.gapMs * 2, GUARD.maxEmergencyGapMs) : GUARD.minEmergencyGapMs;
      this.lastJumpMs = nowMs;
      this.resyncs++;
      this.advise = false;
      return act({ kind: 'resync' });
    }

    if (this.rateWorks === false) {
      this.advise = m >= GUARD.advise;
      return act({ kind: 'ok' });
    }

    // Proving speed changes work: commanded correction vs. what actually happened.
    if (this.trial) {
      this.trial.commanded += (this.rate - 1) * dt;
      if (Math.abs(this.trial.commanded) >= GUARD.trialCorrection) {
        var achieved = d - this.trial.startDrift;   // playing faster (commanded > 0) raises drift toward 0
        if (this.rateWorks === null) {
          if (achieved / this.trial.commanded >= 0.4) this.rateWorks = true;
          else { this.disableRate(); this.advise = m >= GUARD.advise; return act({ kind: 'rate', rate: 1 }); }
        }
        this.trial = null;
      }
    } else if (this.rateWorks === null && m >= GUARD.deadband) {
      this.trial = { startDrift: d, commanded: 0 };
    }

    var r = controlRate(d);
    this.advise = false;
    if (r !== self.rate) { self.rate = r; return act({ kind: 'rate', rate: r }); }
    return act({ kind: 'ok' });
  };

  // ── Clock check against internet time ───────────────────────────────────

  /** "1796361517.620" → { ms, resolution } where resolution is 1 ms or 1000 ms. */
  function parseEpoch(str) {
    var ms = Math.round(parseFloat(str) * 1000);
    var frac = str.split('.')[1] || '';
    return { ms: ms, resolution: /^\d{3}$/.test(frac) && !/^0+$/.test(frac) ? 1 : 1000 };
  }

  var TIME_SOURCES = [
    // Returns "1796361517.620" — epoch seconds with ms. Sends CORS headers.
    { name: 'time.akamai.com', url: 'https://time.akamai.com/?ms', parse: function (t) {
      var m = /^\s*(\d{9,11}(?:\.\d+)?)\s*$/.exec(t);
      return m ? parseEpoch(m[1]) : null;
    } },
    // Returns lines including "ts=1796361506.123" (sometimes whole seconds). Sends CORS headers.
    { name: 'cloudflare.com', url: 'https://cloudflare.com/cdn-cgi/trace', parse: function (t) {
      var m = /(?:^|\n)ts=(\d{9,11}(?:\.\d+)?)/.exec(t);
      return m ? parseEpoch(m[1]) : null;
    } }
  ];

  /**
   * One request: sent at local t0, answered at local t1; the server said
   * serverMs, truncated to `resolution` ms. offset = what to ADD to the local
   * clock to get true time; uncertainty = how far off that estimate can be.
   */
  function clockSample(t0, t1, serverMs, resolution) {
    var res = resolution || 1;
    var rtt = t1 - t0;
    return { offset: serverMs + res / 2 - (t0 + t1) / 2, rtt: rtt, uncertainty: rtt / 2 + res / 2 };
  }

  /** Most certain sample wins; nonsense is ignored. */
  function bestSample(samples) {
    var best = null;
    for (var i = 0; i < samples.length; i++) {
      var s = samples[i];
      if (!s || !isFinite(s.offset) || !(s.rtt >= 0) || s.rtt > 2000) continue;
      if (!best || s.uncertainty < best.uncertainty) best = s;
    }
    return best;
  }

  /**
   * Only correct the TV clock when that can't make it worse: if the estimate
   * is more than twice its uncertainty U, the true error is > U, while what
   * correcting leaves behind is ≤ U.
   */
  function shouldApply(sample) {
    return !!sample && Math.abs(sample.offset) > 2 * sample.uncertainty;
  }

  // ── Settings (storage injected so tests can use a fake) ─────────────────

  var DEFAULT_ANCHOR = '1:29:33';   // measured: the crowd's "Happy New Year!" in our movie.mp4

  function Settings(storage) {
    this.storage = storage;
  }
  Settings.prototype._get = function (k) {
    try { return this.storage.getItem('midnight.' + k); } catch (e) { return null; }
  };
  Settings.prototype._set = function (k, v) {
    try {
      if (v === null) this.storage.removeItem('midnight.' + k);
      else this.storage.setItem('midnight.' + k, String(v));
    } catch (e) { /* private mode etc. — keep going with defaults */ }
  };
  Settings.prototype.anchor = function () {
    var v = parseFloat(this._get('anchor'));
    return isFinite(v) ? v : parseTimecode(DEFAULT_ANCHOR);
  };
  Settings.prototype.anchorIsDefault = function () {
    return !isFinite(parseFloat(this._get('anchor')));
  };
  Settings.prototype.setAnchor = function (seconds) {
    this._set('anchor', Math.max(0, Math.round(seconds * 1000) / 1000));
  };
  Settings.prototype.resetAnchor = function () { this._set('anchor', null); };
  Settings.prototype.customTarget = function () {
    var v = parseFloat(this._get('customTarget'));
    return isFinite(v) ? v : null;
  };
  Settings.prototype.setCustomTarget = function (ms) { this._set('customTarget', ms === null ? null : ms); };
  Settings.prototype.clockCorrection = function () { return this._get('clockCorrection') !== 'off'; };
  Settings.prototype.setClockCorrection = function (on) { this._set('clockCorrection', on ? null : 'off'); };
  /** Your time zone: a ZONES entry, or null to use the TV's own setting. */
  Settings.prototype.timeZone = function () { return zoneById(this._get('timeZone')); };
  Settings.prototype.setTimeZone = function (id) { this._set('timeZone', zoneById(id) ? id : null); };
  /** The offset to use for your clock and your midnight (null = the TV's own time zone). */
  Settings.prototype.homeOffsetMin = function () { var z = this.timeZone(); return z ? z.offsetMin : null; };

  function flag(name, dflt) {
    Settings.prototype[name] = function () { var v = this._get(name); return v === null ? dflt : v === 'on'; };
    Settings.prototype['set' + name.charAt(0).toUpperCase() + name.slice(1)] = function (on) {
      this._set(name, on === dflt ? null : on ? 'on' : 'off');
    };
  }
  flag('cornerClock', false);     // the clock in the corner
  flag('fireworks', true);        // fireworks from the clock at the countdown
  flag('worldMidnights', true);   // celebrate each time zone's midnight as it passes
  flag('clock24', false);         // 24-hour clock (default: 12-hour with am/pm)
  flag('seekWhilePlaying', false); // learned: this TV ignores seeks while paused

  /** Manual clock adjustment (ms), added on top of everything else: for matching a clock you trust. */
  Settings.prototype.clockAdjustMs = function () {
    var v = parseFloat(this._get('clockAdjustMs'));
    return isFinite(v) ? v : 0;
  };
  Settings.prototype.setClockAdjustMs = function (ms) {
    ms = Math.round(ms);
    this._set('clockAdjustMs', ms === 0 ? null : ms);
  };

  /** Learned: how late play() really starts on this TV (ms). */
  Settings.prototype.playLatencyMs = function () {
    var v = parseFloat(this._get('playLatencyMs'));
    return isFinite(v) ? v : 0;
  };
  Settings.prototype.setPlayLatencyMs = function (ms) { this._set('playLatencyMs', Math.round(ms)); };
  /**
   * Speed correction: true (proven to work), false (off), null (not proven yet:
   * the app tests it safely — muted and hidden — at the next start).
   */
  Settings.prototype.rateWorks = function () {
    var v = this._get('rateWorks');
    if (v === 'yes') return true;
    if (v === 'no') return false;
    return null;
  };
  Settings.prototype.setRateWorks = function (v) { this._set('rateWorks', v === null ? null : v ? 'yes' : 'no'); };
  /** Learned: the longest gap between keyframes seen on this TV (s) — how far ahead to aim. */
  Settings.prototype.keyGap = function () {
    var v = parseFloat(this._get('keyGap'));
    return isFinite(v) ? v : 0;
  };
  Settings.prototype.setKeyGap = function (sec) { this._set('keyGap', Math.round(sec * 100) / 100); };

  /**
   * The schedule in force: the nearest midnight. A test/rehearsal target
   * expires by itself one full loop after its countdown, so midnight comes back.
   */
  Settings.prototype.schedule = function (nowMs, duration) {
    var anchor = this.anchor();
    var custom = this.customTarget();
    if (custom !== null) {
      if (nowMs < custom + duration * 1000) return { target: custom, anchor: anchor, custom: true };
      this.setCustomTarget(null);
    }
    return { target: nearestMidnight(nowMs, this.homeOffsetMin()), anchor: anchor, custom: false };
  };

  var api = {
    parseTimecode: parseTimecode,
    formatTimecode: formatTimecode,
    parseTimeOfDay: parseTimeOfDay,
    position: position,
    loopPosition: loopPosition,
    loopDiff: loopDiff,
    nearestMidnight: nearestMidnight,
    ZONES: ZONES,
    zoneById: zoneById,
    offsetLabel: offsetLabel,
    localOffsetMin: localOffsetMin,
    zonedParts: zonedParts,
    formatClock: formatClock,
    startOfDay: startOfDay,
    worldMidnights: worldMidnights,
    dueCelebrations: dueCelebrations,
    nextWorldMidnight: nextWorldMidnight,
    DriftGuard: DriftGuard,
    GUARD: GUARD,
    controlRate: controlRate,
    movieStart: movieStart,
    phase: phase,
    nextMidnight: nextMidnight,
    nextOccurrence: nextOccurrence,
    correction: correction,
    CORRECTION: CORRECTION,
    TIME_SOURCES: TIME_SOURCES,
    clockSample: clockSample,
    bestSample: bestSample,
    shouldApply: shouldApply,
    parseEpoch: parseEpoch,
    Settings: Settings,
    DEFAULT_ANCHOR: DEFAULT_ANCHOR
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MidnightCore = api;
})(this);

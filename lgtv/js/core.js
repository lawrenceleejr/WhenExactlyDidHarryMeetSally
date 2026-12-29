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

  /**
   * The local midnight to aim for when looping: the nearest one, so the loop's
   * phase never changes during the party (it switches to the next night at noon).
   */
  function nearestMidnight(nowMs) {
    var d = new Date(nowMs);
    if (d.getHours() >= 12) d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /**
   * The local midnight to aim for: the one that just passed if the movie is
   * still running relative to it, otherwise the next one.
   */
  function nextMidnight(nowMs, anchor, duration) {
    return nextOccurrence(0, nowMs, anchor, duration);
  }

  /** Next local occurrence of a time of day (keeping one still in its tail). */
  function nextOccurrence(secondsIntoDay, nowMs, anchor, duration) {
    var tailMs = Math.max(0, duration - anchor) * 1000;
    var d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    var whole = Math.floor(secondsIntoDay);
    d.setHours(Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60,
               Math.round((secondsIntoDay - whole) * 1000));
    if (nowMs < d.getTime() + tailMs) return d.getTime();
    d.setDate(d.getDate() + 1);
    return d.getTime();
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

  // ── Drift guard ─────────────────────────────────────────────────────────
  //
  // TV players are not desktop browsers: seeks may land on the keyframe before
  // the requested time, changing playbackRate may be ignored or may itself
  // restart from a keyframe, and currentTime can be noisy. So the guard:
  //   * ignores the first seconds after every (re)start, then uses the median of
  //     the last 3 readings;
  //   * nudges speed ±5 % for small errors, but checks it actually helps, and
  //     gives up on speed changes for good if it doesn't;
  //   * re-syncs (seek-ahead, see app.js) only for big errors, and never in a
  //     loop: each re-sync that doesn't stick doubles the wait before the next.

  var GUARD = {
    settleMs: 2500, deadband: 0.06, noRateResync: 0.25, jumpThreshold: 1.0, nudge: 0.05,
    minJumpGapMs: 10000, maxJumpGapMs: 120000, rateTrialMs: 8000
  };

  function median(xs) {
    var s = xs.slice().sort(function (a, b) { return a - b; });
    var n = s.length;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  }

  function DriftGuard(rateWorks) {
    this.rateWorks = rateWorks === undefined ? null : rateWorks;   // null = not known yet
    this.jumpGapMs = GUARD.minJumpGapMs;
    this.lastJumpMs = -Infinity;
    this.resyncs = 0;
    this.restart(-Infinity);
  }

  /** Call whenever playback (re)starts. */
  DriftGuard.prototype.restart = function (nowMs) {
    this.history = [];
    this.settleUntil = nowMs + GUARD.settleMs;
    this.nudge = null;
    this.awaitingStartError = true;
  };

  /** Speed changes don't work on this player: stop using them. */
  DriftGuard.prototype.disableRate = function () {
    this.rateWorks = false;
    this.nudge = null;
  };

  /**
   * drift = actual − expected (s). Returns an action:
   *   {kind:'hold'}  {kind:'ok'}  {kind:'rate', rate}  {kind:'resync'}
   * plus startError (the first settled reading after a start) for latency learning.
   */
  DriftGuard.prototype.update = function (drift, nowMs) {
    if (nowMs < this.settleUntil) return { kind: 'hold' };
    var extra = {};
    if (this.awaitingStartError) { this.awaitingStartError = false; extra.startError = drift; }
    function act(o) { if ('startError' in extra) o.startError = extra.startError; return o; }

    this.history.push(drift);
    if (this.history.length > 3) this.history.shift();
    var d = median(this.history);
    var m = Math.abs(d);

    var big = m >= GUARD.jumpThreshold || (this.rateWorks === false && m >= GUARD.noRateResync);
    if (big) {
      if (this.history.length < 2) return act({ kind: 'hold' });
      if (nowMs - this.lastJumpMs < this.jumpGapMs) return act({ kind: 'hold', backoff: true });
      // A re-sync soon after the previous one means that one didn't stick: back off.
      this.jumpGapMs = nowMs - this.lastJumpMs < 3 * this.jumpGapMs
        ? Math.min(this.jumpGapMs * 2, GUARD.maxJumpGapMs) : GUARD.minJumpGapMs;
      this.lastJumpMs = nowMs;
      this.resyncs++;
      return act({ kind: 'resync' });
    }
    if (m < GUARD.deadband) {
      var was = this.nudge !== null;
      this.nudge = null;
      return act(was ? { kind: 'rate', rate: 1 } : { kind: 'ok' });
    }
    if (this.rateWorks === false) return act({ kind: 'ok' });   // small error we can't fix gently: live with it

    var rate = d > 0 ? 1 - GUARD.nudge : 1 + GUARD.nudge;
    if (!this.nudge || this.nudge.rate !== rate) {
      this.nudge = { since: nowMs, startAbs: m, rate: rate };
    } else if (this.rateWorks === null && nowMs - this.nudge.since >= GUARD.rateTrialMs) {
      var expected = GUARD.nudge * (nowMs - this.nudge.since) / 1000;
      if (this.nudge.startAbs - m >= 0.4 * expected) this.rateWorks = true;
      else { this.disableRate(); return act({ kind: 'rate', rate: 1 }); }
    }
    return act({ kind: 'rate', rate: rate });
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
   * Gentle speed corrections: true (they work), false (off), null (try them and see).
   * Never chosen ⇒ off on webOS TVs (their players may restart from a keyframe
   * when the speed changes), try elsewhere.
   */
  Settings.prototype.rateWorks = function (isTV) {
    var v = this._get('rateWorks');
    if (v === 'yes') return true;
    if (v === 'no') return false;
    if (v === 'try') return null;
    return isTV ? false : null;
  };
  Settings.prototype.setRateWorks = function (v) { this._set('rateWorks', v === null ? 'try' : v ? 'yes' : 'no'); };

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
    return { target: nearestMidnight(nowMs), anchor: anchor, custom: false };
  };

  var api = {
    parseTimecode: parseTimecode,
    formatTimecode: formatTimecode,
    parseTimeOfDay: parseTimeOfDay,
    position: position,
    loopPosition: loopPosition,
    loopDiff: loopDiff,
    nearestMidnight: nearestMidnight,
    DriftGuard: DriftGuard,
    GUARD: GUARD,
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

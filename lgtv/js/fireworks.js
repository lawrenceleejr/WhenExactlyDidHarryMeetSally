/*
 * Fireworks on a canvas over the movie: rockets rise from a point (the corner
 * clock) and burst. Plain ES2015, no dependencies; capped so a TV keeps up.
 *
 *   var fw = new Fireworks(canvasElement);
 *   fw.show({ x: 1700, y: 1000 }, true);   // big show (midnight)
 *   fw.show({ x: 1700, y: 1000 }, false);  // a small burst (another city's midnight)
 */
(function (root) {
  'use strict';

  var GRAVITY = 150;          // px/s²
  var MAX_SPARKS = 1800;
  var PALETTE = [45, 45, 30, 0, 200, 280, 120];   // hues; gold weighted

  function rand(a, b) { return a + Math.random() * (b - a); }

  function Fireworks(canvas) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.pending = [];
    this.rockets = [];
    this.sparks = [];
    this.running = false;
    this.last = 0;
    this.shows = 0;
  }

  Fireworks.prototype.active = function () { return this.running; };
  Fireworks.prototype.count = function () { return this.sparks.length + this.rockets.length; };

  /** Queue a show. origin: {x, y} in CSS pixels; big: midnight-sized or a single small burst. */
  Fireworks.prototype.show = function (origin, big) {
    var now = Date.now();
    var n = big ? 16 : 2, span = big ? 11000 : 500;
    for (var i = 0; i < n; i++) {
      this.pending.push({ at: now + (big ? i * span / n + rand(0, 350) : i * 260), origin: origin, big: big });
    }
    // The first big rocket leaves the instant it's midnight.
    if (big) this.pending[this.pending.length - n].at = now;
    this.shows++;
    this.start();
  };

  Fireworks.prototype.start = function () {
    if (this.running) return;
    this.running = true;
    this.c.hidden = false;
    var w = this.c.clientWidth || root.innerWidth, h = this.c.clientHeight || root.innerHeight;
    if (this.c.width !== w) this.c.width = w;
    if (this.c.height !== h) this.c.height = h;
    this.last = 0;
    var self = this;
    root.requestAnimationFrame(function (t) { self.frame(t); });
  };

  Fireworks.prototype.launch = function (p) {
    var W = this.c.width, H = this.c.height;
    var tx = Math.max(W * 0.08, Math.min(W * 0.92, p.origin.x + rand(-0.55, 0.15) * W));
    var ty = H * rand(0.1, p.big ? 0.42 : 0.5);
    var T = rand(1.0, 1.5);
    this.rockets.push({
      x: p.origin.x, y: p.origin.y, px: p.origin.x, py: p.origin.y,
      vx: (tx - p.origin.x) / T, vy: (ty - p.origin.y - 0.5 * GRAVITY * T * T) / T,
      t: 0, T: T, big: p.big, hue: PALETTE[Math.floor(Math.random() * PALETTE.length)]
    });
  };

  Fireworks.prototype.burst = function (r) {
    var n = Math.min(r.big ? 120 : 70, MAX_SPARKS - this.sparks.length);
    var speed = r.big ? 330 : 240;
    var twoTone = Math.random() < 0.4, hue2 = (r.hue + 40 + rand(0, 80)) % 360;
    for (var i = 0; i < n; i++) {
      var a = (i / n) * Math.PI * 2 + rand(-0.05, 0.05);
      var v = speed * (0.35 + 0.65 * Math.sqrt(Math.random()));
      var life = rand(1.3, 2.2);
      this.sparks.push({
        x: r.x, y: r.y, px: r.x, py: r.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
        age: 0, life: life, hue: twoTone && i % 2 ? hue2 : r.hue,
        white: r.hue === 45 && Math.random() < 0.25
      });
    }
  };

  Fireworks.prototype.frame = function (t) {
    var dt = this.last ? Math.min(0.05, (t - this.last) / 1000) : 0.016;
    this.last = t;
    var now = Date.now(), ctx = this.ctx, i;

    for (i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i].at <= now) { this.launch(this.pending[i]); this.pending.splice(i, 1); }
    }

    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.c.width, this.c.height);
    ctx.globalCompositeOperation = 'lighter';

    // Rockets: a bright head with a short trail; burst at the top of the arc.
    for (i = this.rockets.length - 1; i >= 0; i--) {
      var r = this.rockets[i];
      r.px = r.x; r.py = r.y;
      r.vy += GRAVITY * dt;
      r.x += r.vx * dt; r.y += r.vy * dt; r.t += dt;
      ctx.strokeStyle = 'hsla(40, 100%, 80%, 0.9)';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(r.px, r.py); ctx.lineTo(r.x, r.y); ctx.stroke();
      ctx.fillStyle = '#fff8e6';
      ctx.fillRect(r.x - 2, r.y - 2, 4, 4);
      if (r.t >= r.T) { this.burst(r); this.rockets.splice(i, 1); }
    }

    // Sparks: drag, gravity, fade, a little twinkle near the end.
    var drag = Math.pow(0.18, dt);
    for (i = this.sparks.length - 1; i >= 0; i--) {
      var s = this.sparks[i];
      s.age += dt;
      if (s.age >= s.life) { this.sparks.splice(i, 1); continue; }
      s.px = s.x; s.py = s.y;
      s.vx *= drag; s.vy = s.vy * drag + GRAVITY * 0.55 * dt;
      s.x += s.vx * dt; s.y += s.vy * dt;
      var k = 1 - s.age / s.life;
      var alpha = Math.pow(k, 1.3) * (s.age > s.life * 0.6 && Math.random() < 0.3 ? 0.35 : 1);
      ctx.strokeStyle = s.white ? 'rgba(255,250,235,' + alpha + ')'
                                : 'hsla(' + s.hue + ', 100%, ' + (55 + 25 * k) + '%, ' + alpha + ')';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(s.px, s.py); ctx.lineTo(s.x, s.y); ctx.stroke();
    }

    if (this.pending.length || this.rockets.length || this.sparks.length) {
      var self = this;
      root.requestAnimationFrame(function (tt) { self.frame(tt); });
    } else {
      ctx.clearRect(0, 0, this.c.width, this.c.height);
      this.running = false;
      this.c.hidden = true;
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Fireworks;
  else root.Fireworks = Fireworks;
})(this);

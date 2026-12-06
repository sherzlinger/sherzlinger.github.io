/* Motion-robust PPG demo -- projects/ppg-kalman.js.
   Self-contained: generates a synthetic 52 Hz wrist PPG + accelerometer in the browser and runs
   band-pass -> accelerometer Kalman canceller -> scalar Kalman -> peaks / HR / DFT on it. Nothing is fetched. */
(function () {
  "use strict";
  var FS = 52, LEN = 30;
  var H = [0.8, 3.0, 1.9, -0.65];          // the accel -> PPG coupling the canceller has to learn (never shown to it)
  var PRESETS = {
    rest: { hr: 62, bursts: [], swing: 0, cad: 1, jerk: 0,
            note: "Sitting still at 62 bpm. No motion, so the canceller has nothing to do; the band-pass and smoother carry it." },
    walk: { hr: 92, bursts: [[2, 30]], swing: 0.22, cad: 0.95, jerk: 0.3,
            note: "Walking at 92 bpm from t = 2 s, arm swinging at 0.95 Hz. Watch the canceller learn during the first few seconds of movement." },
    run:  { hr: 124, bursts: [[9, 23]], swing: 0.45, cad: 1.35, jerk: 0.6,
            note: "Resting, then a 14 s run at 124 bpm with a hard 1.35 Hz arm swing and its 2.7 Hz harmonic either side of the pulse." },
    arm:  { hr: 66, bursts: [[5, 8], [14, 19.5], [24, 27.5]], swing: 0.3, cad: 1.45, jerk: 0.5,
            note: "Resting at 66 bpm with three bouts of arm swinging at 1.45 Hz (87 per minute), right inside the heart-rate band." }
  };
  var ui = { preset: "arm", bp: true, hp: 0.5, lp: 4, acc: true, taps: 4, qw: -5, beta: 0, kf: true, q: -2.5, r: -0.5,
             raw: true, accT: true, art: true, filt: true, beats: true, span: 10, view0: 0 };
  var D = null, R = null;
  var $ = function (id) { return document.getElementById(id); };
  function css(v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }

  /* ------------------------------------------------------------ synthetic signal */
  /* Physiological model (general physiology, not from any recording). Per beat the blood-volume pulse v rises in ~0.1 s to 1,
     then decays exponentially with a small dicrotic wave ~40-55 % into the beat. The sensor sees LIGHT, which falls as blood
     volume rises, so raw = -v + baseline: each beat is a slow rise and a sharp drop. Beat intervals carry +-4 % respiratory
     sinus arrhythmia plus ~1 % random; baseline = breathing wander + slow drift; white noise ~2.5 % of the pulse; ADC step 0.01. */
  function bvp(tau, T) {
    var tr = Math.min(0.11, 0.2 * T), td = 0.27 * T;
    if (tau < 0) return 0;
    if (tau < tr) return 0.5 - 0.5 * Math.cos(Math.PI * tau / tr);
    var x = (tau - 0.52 * T) / (0.07 * T);
    return Math.exp(-(tau - tr) / td) + 0.1 * Math.exp(-0.5 * x * x);
  }
  function synth(p) {
    var N = LEN * FS, seed = 11, jerk = 0, i, j, fb = p.hr > 100 ? 0.35 : 0.25;
    var rnd = function () { seed = (seed * 9301 + 49297) % 233280; return seed / 233280 - 0.5; };
    var on = [], rr = [], tb = -0.4;
    while (tb < LEN + 2) { var T = 60 / p.hr * (1 + 0.04 * Math.sin(2 * Math.PI * fb * tb) + 0.012 * rnd()); on.push(tb); rr.push(T); tb += T; }
    var t = new Float64Array(N), raw = new Float64Array(N), acc = new Float64Array(N), art = new Float64Array(N), mv = new Float64Array(N), kb = 0;
    for (i = 0; i < N; i++) {
      var tt = i / FS, env = 0;
      while (kb + 1 < on.length && on[kb + 1] <= tt) kb++;
      var v = bvp(tt - on[kb], rr[kb]) + (kb ? bvp(tt - on[kb - 1], rr[kb - 1]) : 0);
      var base = 0.32 * Math.sin(2 * Math.PI * fb * tt + 0.9 + 0.3 * Math.sin(2 * Math.PI * 0.02 * tt)) + 0.2 * Math.sin(2 * Math.PI * 0.031 * tt + 1.3) + 0.12 * Math.sin(2 * Math.PI * 0.011 * tt);
      p.bursts.forEach(function (b) {
        var e = Math.min(tt - b[0], b[1] - tt) / 0.3;
        if (e > 0) env = Math.max(env, e >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * e));
      });
      jerk += 0.25 * (rnd() - jerk);
      mv[i] = env * (p.swing * Math.sin(2 * Math.PI * p.cad * tt) + 0.33 * p.swing * Math.sin(4 * Math.PI * p.cad * tt + 0.7) + p.jerk * jerk);
      for (j = 0; j < H.length && j <= i; j++) art[i] += H[j] * mv[i - j];
      acc[i] = 1 + mv[i] + 0.009 * rnd();                                   // |a| in g: gravity + movement + ~4 mg sensor noise
      t[i] = tt; raw[i] = Math.round((-v + base + 0.087 * rnd() + art[i] + env * 0.12 * rnd()) / 0.01) * 0.01;   // last noise term: motion the accel can't see
    }
    var accD = Float64Array.from(acc); biquad(accD, accD, "hp", 0.3); biquad(accD, accD, "lp", 10);   // display copy: band-passed, in g
    return { t: t, raw: raw, acc: acc, accD: accD, art: art, hr: p.hr, bursts: p.bursts };
  }

  /* ------------------------------------------------------------ filters (same maths as the lab) */
  function biquad(x, out, type, f0) {
    var w = 2 * Math.PI * f0 / FS, al = Math.sin(w) / (2 * 0.707), c = Math.cos(w), b0, b1, b2;
    if (type === "lp") { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; } else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    var a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
    var x0 = x[0], x1 = x0, x2 = x0, y1 = type === "lp" ? x0 : 0, y2 = y1;
    for (var i = 0; i < x.length; i++) {
      var v = x[i], o = (b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = v; y2 = y1; y1 = o; out[i] = o;
    }
  }
  function bandpass(x, hp, lp) { biquad(x, x, "hp", hp); biquad(x, x, "lp", lp); }
  // x_k = x_{k-1} + w (Q), z_k = x_k + v (R_k = R (1 + beta env_k^2)); env = null -> plain R.
  function kalman(x, Q, Rv, env, beta) {
    var est = x[0], P = 1;
    for (var i = 0; i < x.length; i++) {
      P += Q; var Rk = env ? Rv * (1 + beta * env[i] * env[i]) : Rv, K = P / (P + Rk);
      est += K * (x[i] - est); P *= (1 - K); x[i] = est;
    }
  }
  function steadyK(Q, Rv) { var P = 1; for (var i = 0; i < 200; i++) { P += Q; P *= Rv / (P + Rv); } return (P + Q) / (P + Q + Rv); }
  // Reference: the accel through the same band-pass (or mean removed), scaled to unit RMS; env = 0.25 s RMS envelope.
  function accelRef(bp, hp, lp) {
    var N = D.acc.length, u = Float64Array.from(D.acc), env = new Float64Array(N), i, m = 0, ss = 0;
    if (bp) bandpass(u, hp, lp); else { for (i = 0; i < N; i++) m += u[i]; m /= N; for (i = 0; i < N; i++) u[i] -= m; }
    for (i = 0; i < N; i++) ss += u[i] * u[i];
    var sa = Math.sqrt(ss / N) || 1, al = 1 - Math.exp(-1 / (0.25 * FS)), p = 0;
    for (i = 0; i < N; i++) { u[i] /= sa; p += al * (u[i] * u[i] - p); env[i] = Math.sqrt(p); }
    return { u: u, env: env };
  }
  /* Kalman adaptive canceller. State w = L FIR taps; w_k = w_{k-1} + q (Q_w R_e I); y_k = u_k' w_k + e_k (R_e).
     Output = y_k - u_k' w_{k-1} (prior), so the current beat is never fitted. R_e = 10 s running variance of the
     output; P's diagonal stops growing at 10 R_e during still stretches. Overwrites y; returns {art, w}. */
  function cancel(y, u, L, Qw) {
    var N = y.length, w = new Float64Array(L), h = new Float64Array(L), Ph = new Float64Array(L), P = [], art = new Float64Array(N), i, j, k;
    var m = 0, v = 0; for (i = 0; i < N; i++) m += y[i]; m /= N; for (i = 0; i < N; i++) v += (y[i] - m) * (y[i] - m);
    var Re = Math.max(1e-12, v / N), al = 1 / (10 * FS);
    for (j = 0; j < L; j++) { P.push(new Float64Array(L)); P[j][j] = 10 * Re; }
    for (i = 0; i < N; i++) {
      var yh = 0;
      for (j = 0; j < L; j++) { h[j] = i - j >= 0 ? u[i - j] : 0; yh += h[j] * w[j]; }
      var e = y[i] - yh; art[i] = yh; y[i] = e;
      for (j = 0; j < L; j++) if (P[j][j] < 10 * Re) P[j][j] += Qw * Re;
      var s = Re;
      for (j = 0; j < L; j++) { Ph[j] = 0; for (k = 0; k < L; k++) Ph[j] += P[j][k] * h[k]; s += h[j] * Ph[j]; }
      for (j = 0; j < L; j++) { w[j] += Ph[j] / s * e; for (k = 0; k < L; k++) P[j][k] -= Ph[j] * Ph[k] / s; }
      Re = Math.max(1e-12, Re + al * (e * e - Re));
    }
    return { art: art, w: w };
  }
  function detectPeaks(y) {
    var peaks = [], block = 10 * FS, last = -1e9, N = y.length;
    for (var s0 = 0; s0 < N; s0 += block) {
      var s1 = Math.min(N, s0 + block), n = s1 - s0, m = 0, v = 0, i;
      if (n < 5) continue;
      for (i = s0; i < s1; i++) m += y[i]; m /= n;
      for (i = s0; i < s1; i++) v += (y[i] - m) * (y[i] - m);
      var thr = m + 0.5 * Math.sqrt(v / n);
      for (i = Math.max(s0, 2); i < Math.min(s1, N - 2); i++) {
        var p = y[i];
        if (p > thr && p >= y[i - 1] && p >= y[i + 1] && p >= y[i - 2] && p >= y[i + 2] && i - last > 0.33 * FS) { peaks.push(i); last = i; }
      }
    }
    return peaks;
  }

  function process() {
    var N = D.raw.length, y = Float64Array.from(D.raw);
    var lp = Math.min(ui.lp, 0.45 * FS), hp = Math.min(ui.hp, lp * 0.9), ref = null, out = { art: null, w: null, removed: null };
    if (ui.bp) bandpass(y, hp, lp);
    if (ui.acc || ui.beta > 0) ref = accelRef(ui.bp, hp, lp);
    if (ui.acc) {
      out.pre = Float64Array.from(y);
      var c = cancel(y, ref.u, ui.taps, Math.pow(10, ui.qw));
      out.art = c.art; out.w = c.w;
      var ta = Float64Array.from(D.art), er = 0, ea = 0;          // exact score: the true artifact, filtered the same way
      if (ui.bp) bandpass(ta, hp, lp);
      for (var i = 0; i < N; i++) if (D.art[i]) { er += (c.art[i] - ta[i]) * (c.art[i] - ta[i]); ea += ta[i] * ta[i]; }
      out.removed = ea ? Math.max(0, 1 - er / ea) : null;
    }
    if (ui.kf) kalman(y, Math.pow(10, ui.q), Math.pow(10, ui.r), ui.beta > 0 ? ref.env : null, ui.beta);
    out.filt = y; out.peaks = detectPeaks(y); out.hp = hp; out.lp = lp;
    R = out;
  }

  function analyse() {
    var a = Math.floor(ui.view0 * FS), b = Math.min(D.t.length, Math.ceil((ui.view0 + ui.span) * FS)), y = R.filt;
    var pk = R.peaks.filter(function (i) { return i >= a && i < b; }), ibis = [], k;
    for (k = 1; k < pk.length; k++) ibis.push((pk[k] - pk[k - 1]) / FS);
    ibis.sort(function (x, z) { return x - z; });
    var hr = ibis.length >= 2 ? Math.round(60 / ibis[ibis.length >> 1]) : null;
    var m = 0, n = b - a, freqs = [], mags = [];
    for (k = a; k < b; k++) m += y[k]; m /= n;
    for (var f = 0.05; f <= 4.0001; f += 0.05) {
      var re = 0, im = 0, w = 2 * Math.PI * f / FS;
      for (k = a; k < b; k++) { var d = y[k] - m; re += d * Math.cos(w * (k - a)); im -= d * Math.sin(w * (k - a)); }
      freqs.push(f); mags.push(Math.sqrt(re * re + im * im));
    }
    var p = 0; for (k = 1; k < mags.length; k++) if (freqs[k] > 0.6 && mags[k] > mags[p]) p = k;
    var total = 0, near = 0;
    for (k = 0; k < mags.length; k++) { total += mags[k] * mags[k]; if (Math.abs(freqs[k] - freqs[p]) <= 0.15) near += mags[k] * mags[k]; }
    return { hr: hr, ibis: ibis.length, freqs: freqs, mags: mags, peak: freqs[p], snr: 10 * Math.log10(near / Math.max(1e-9, total - near)), a: a, b: b };
  }

  /* ------------------------------------------------------------ drawing */
  function fit(cv) {
    var r = cv.getBoundingClientRect(), d = window.devicePixelRatio || 1, w = Math.max(1, Math.round(r.width * d)), h = Math.max(1, Math.round(r.height * d));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    var ctx = cv.getContext("2d"); ctx.setTransform(d, 0, 0, d, 0, 0); return { ctx: ctx, w: r.width, h: r.height };
  }
  function line(ctx, arr, a, b, X, top, bot, color, width, rng) {
    var lo = Infinity, hi = -Infinity, i;
    if (rng) { lo = rng[0]; hi = rng[1]; } else for (i = a; i < b; i++) { if (arr[i] < lo) lo = arr[i]; if (arr[i] > hi) hi = arr[i]; }
    var span = (hi - lo) || 1, Y = function (v) { return bot - (v - lo) / span * (bot - top); };
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = "round"; ctx.beginPath();
    for (i = a; i < b; i++) { var x = X(i / FS), yv = Y(arr[i]); if (i === a) ctx.moveTo(x, yv); else ctx.lineTo(x, yv); }
    ctx.stroke(); return Y;
  }
  var ACC_RANGE = 0.5;
  function draw(r) {
    var P = fit($("cv")), ctx = P.ctx, W = P.w, Hh = P.h, x0 = ui.view0, x1 = ui.view0 + ui.span;
    var X = function (t) { return (t - x0) / (x1 - x0) * W; }, a = r.a, b = r.b, i;
    ctx.clearRect(0, 0, W, Hh);
    ctx.fillStyle = css("--tr-motion");
    D.bursts.forEach(function (m) { if (m[1] > x0 && m[0] < x1) ctx.fillRect(X(m[0]), 0, X(Math.min(m[1], LEN)) - X(m[0]), Hh - 16); });
    ctx.strokeStyle = css("--line-soft"); ctx.lineWidth = 1; ctx.fillStyle = css("--text-mute"); ctx.font = "11px " + css("--mono");
    var st = ui.span > 12 ? 5 : 2;
    for (var g = Math.ceil(x0 / st) * st; g <= x1; g += st) { var gx = X(g); ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, Hh - 16); ctx.stroke(); ctx.fillText(g + " s", gx + 3, Hh - 4); }
    if (ui.raw) line(ctx, D.raw, a, b, X, 8, Hh - 30, css("--tr-raw"), 1.1);
    if (ui.accT) {                       // accel on a FIXED +-0.5 g scale (band-passed, gravity removed): still = flat, bursts stand out
      var top = Hh * 0.66, bot = Hh - 22;
      ctx.save(); ctx.beginPath(); ctx.rect(0, top, W, bot - top); ctx.clip();
      ctx.strokeStyle = css("--line-soft"); ctx.beginPath(); ctx.moveTo(0, (top + bot) / 2); ctx.lineTo(W, (top + bot) / 2); ctx.stroke();
      line(ctx, D.accD, a, b, X, top, bot, css("--tr-acc"), 1.1, [-ACC_RANGE, ACC_RANGE]);
      ctx.restore();
      ctx.fillStyle = css("--text-mute"); ctx.font = "10px " + css("--mono"); ctx.fillText("accel \u00b1" + ACC_RANGE + " g", 4, top + 10);
    }
    if (ui.art && R.art) {
      // the artifact estimate on the scale of the band-passed signal it is subtracted from
      var lo = Infinity, hi = -Infinity;
      for (i = a; i < b; i++) { if (R.pre[i] < lo) lo = R.pre[i]; if (R.pre[i] > hi) hi = R.pre[i]; }
      line(ctx, R.art, a, b, X, 26, Hh - 44, css("--tr-art"), 1.6, [lo, hi]);
    }
    var Yf = null;
    if (ui.filt || ui.beats) { ctx.save(); if (!ui.filt) ctx.globalAlpha = 0; Yf = line(ctx, R.filt, a, b, X, 26, Hh - 44, css("--tr-filt"), 2); ctx.restore(); }
    if (ui.beats && Yf) {
      ctx.fillStyle = css("--tr-beat");
      R.peaks.forEach(function (k) { if (k >= a && k < b) { ctx.beginPath(); ctx.arc(X(k / FS), Yf(R.filt[k]), 3.5, 0, 7); ctx.fill(); } });
    }
  }
  function drawSpec(r) {
    var P = fit($("spc")), ctx = P.ctx, W = P.w, Hh = P.h, X = function (f) { return f / 4 * (W - 8) + 4; };
    ctx.clearRect(0, 0, W, Hh);
    ctx.fillStyle = css("--text-mute"); ctx.font = "11px " + css("--mono");
    [0, 1, 2, 3, 4].forEach(function (f) { ctx.fillText(f + (f === 4 ? " Hz" : ""), Math.min(X(f), W - 34), Hh - 2); });
    var mx = Math.max.apply(null, r.mags) || 1;
    ctx.strokeStyle = css("--text-dim"); ctx.lineWidth = 1.6; ctx.beginPath();
    r.mags.forEach(function (m, k) { var x = X(r.freqs[k]), y = Hh - 18 - m / mx * (Hh - 26); if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.stroke();
    ctx.strokeStyle = css("--tr-beat"); ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(X(D.hr / 60), 0); ctx.lineTo(X(D.hr / 60), Hh - 16); ctx.stroke(); ctx.setLineDash([]);
  }

  /* ------------------------------------------------------------ UI */
  function render() {
    var r = analyse(), err = r.hr == null ? null : Math.abs(r.hr - D.hr);
    draw(r); drawSpec(r);
    $("hrV").innerHTML = (r.hr == null ? "--" : r.hr) + "<small>bpm</small>";
    $("hrV").className = "v " + (err == null ? "" : err <= 3 ? "good" : "bad");
    $("hrS").textContent = "true " + D.hr + " bpm" + (r.hr == null ? " · need 3+ beats" : " · from " + r.ibis + " intervals");
    var pkBpm = Math.round(r.peak * 60);
    $("pkV").innerHTML = r.peak.toFixed(2) + "<small>Hz</small>";
    $("pkV").className = "v " + (Math.abs(pkBpm - D.hr) <= 6 ? "good" : "bad");
    $("pkS").textContent = "= " + pkBpm + " /min" + (Math.abs(pkBpm - D.hr) <= 6 ? " · the heart" : " · not the heart");
    $("snrV").innerHTML = r.snr.toFixed(1) + "<small>dB</small>";
    $("artV").innerHTML = R.removed == null ? "--" : Math.round(R.removed * 100) + "<small>%</small>";
    $("artS").textContent = !ui.acc ? "canceller off" : R.removed == null ? "no motion in this scenario" : "of the true artifact's power, all 30 s";
    var any = D.bursts.length > 0, mid = r.hr != null && err > 3;
    $("tip").textContent = !any ? "No movement here, so all three stages agree. Pick Arm swing or Running burst to see why the canceller exists."
      : !ui.acc && mid ? "Heart rate is off by " + err + " bpm: the arm swing sits inside the pass band, so the band-pass and the smoother let it through. Switch on the accel canceller."
      : !ui.acc ? "Canceller is off. Drag the view onto a shaded motion stretch and compare the spectral peak with the dashed true heart rate."
      : ui.qw > -2.5 ? "Q_w is high: the taps adapt so fast they start chasing the pulse itself. Watch the artifact estimate pick up heartbeats."
      : ui.beta > 0 ? "Motion R gain is on: the smoother distrusts samples while the arm moves, so it also flattens real beats there. Compare the beat count with β at 0."
      : "The orange trace is what the canceller predicts from the accelerometer alone. It is subtracted before the smoother, so the beats survive the movement.";
  }
  var raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(function () { raf = 0; render(); }); }
  function labels() {
    $("hpV").textContent = Math.min(ui.hp, ui.lp * 0.9).toFixed(2) + " Hz"; $("hpWarn").style.display = ui.hp > 0.9 ? "" : "none"; $("lpV").textContent = ui.lp.toFixed(1) + " Hz";
    $("tapsV").textContent = ui.taps + " (" + Math.round(ui.taps / FS * 1000) + " ms)";
    $("qwV").textContent = Math.pow(10, ui.qw).toExponential(1) + "·R_e"; $("betaV").textContent = ui.beta.toFixed(1);
    var Q = Math.pow(10, ui.q), Rv = Math.pow(10, ui.r), K = steadyK(Q, Rv);
    $("qV").textContent = Q.toExponential(1); $("rV").textContent = Rv.toExponential(1);
    $("kV").innerHTML = "steady gain <b>K = " + K.toFixed(3) + "</b> &asymp; " + (FS / (2 * Math.PI) * -Math.log(1 - K)).toFixed(2) + " Hz one-pole";
    $("wV").innerHTML = R && R.w ? "learned taps <b>" + [].map.call(R.w, function (x) { return x.toFixed(2); }).join(", ") + "</b>" : "";
    $("bpBox").classList.toggle("off", !ui.bp); $("accBox").classList.toggle("off", !ui.acc); $("kfBox").classList.toggle("off", !ui.kf);
    $("pNote").textContent = PRESETS[ui.preset].note;
    [].forEach.call(document.querySelectorAll(".presets button"), function (bt) { bt.setAttribute("aria-pressed", bt.getAttribute("data-p") === ui.preset); });
    $("zAll").setAttribute("aria-pressed", ui.span === LEN); $("z10").setAttribute("aria-pressed", ui.span !== LEN);
    $("panRow").style.display = ui.span === LEN ? "none" : ""; $("pan").value = ui.view0;
  }
  function update() { process(); labels(); schedule(); }
  function setPreset(k) {
    optReset(); ui.preset = k; D = synth(PRESETS[k]);
    var b = PRESETS[k].bursts.filter(function (x) { return x[0] > 1; })[0];   // open the 10 s view on the first movement
    ui.view0 = ui.span === LEN || !b ? 0 : Math.max(0, Math.min(LEN - ui.span, b[0] - 2));
    update();
  }

  /* ------------------------------------------------------------ Optimize filters
     Scores the processed signal over the whole 30 s scenario (no ground truth is used to search; the truth is only reported):
       score = spectral concentration (power within +-0.15 Hz of the dominant 0.7-3.5 Hz peak / all power 0.5-4 Hz)
             + beat regularity (1 - robust CV of beat intervals - 0.5 * share of intervals >20 % off the median, minus a penalty
               for a median HR outside 40-200 and for HR jumps between 10 s blocks)
             - rho^2, rho = best |correlation| (lags 0-13 samples, the smoother delays the output) of the output with the band-passed accelerometer (a rhythmic arm
               swing is regular and narrow-band, so without this term it scores as a perfect heartbeat).
     HP <= 0.9 Hz and LP >= 2.5 Hz are hard bounds. Coordinate descent (coarse lists, then a fine pass), run in 20 ms slices. */
  var OPT = { running: false, undo: null, timer: 0, cancel: null }, OPT_KEYS = ["bp", "kf", "hp", "lp", "q", "r", "acc", "taps", "qw", "beta"];
  function optReset() {
    if (OPT.timer) clearTimeout(OPT.timer);
    OPT.timer = 0; OPT.running = false; OPT.undo = null;
    $("optNote").textContent = ""; $("optUndo").style.display = "none"; $("optCancel").style.display = "none"; $("optGo").disabled = false;
  }
  function median(a) { var s = a.slice().sort(function (x, y) { return x - y; }), n = s.length; return n ? (n % 2 ? s[n >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2])) : NaN; }
  function scoreNow() {
    var y = R.filt, n = y.length, m = 0, k, f, freqs = [], pw = [], total = 0, tot05 = 0;
    for (k = 0; k < n; k++) m += y[k]; m /= n;
    for (f = 0.05; f <= 4.0001; f += 0.05) {
      var re = 0, im = 0, w = 2 * Math.PI * f / FS;
      for (k = 0; k < n; k += 2) { var d = y[k] - m; re += d * Math.cos(w * k); im -= d * Math.sin(w * k); }
      freqs.push(f); pw.push(re * re + im * im); total += re * re + im * im; if (f >= 0.5) tot05 += re * re + im * im;
    }
    var p = -1, near = 0, near05 = 0;
    for (k = 0; k < freqs.length; k++) if (freqs[k] >= 0.7 && freqs[k] <= 3.5 && (p < 0 || pw[k] > pw[p])) p = k;
    for (k = 0; k < freqs.length; k++) if (Math.abs(freqs[k] - freqs[p]) <= 0.15) { near += pw[k]; if (freqs[k] >= 0.5) near05 += pw[k]; }
    var conc = tot05 > 0 ? near05 / tot05 : 0, snr = 10 * Math.log10(Math.max(1e-12, near) / Math.max(1e-12, total - near));
    var ibis = [], blocks = {}, pk = R.peaks;
    for (k = 1; k < pk.length; k++) { var ib = (pk[k] - pk[k - 1]) / FS; ibis.push(ib); var bk = Math.floor(pk[k] / FS / 10); (blocks[bk] = blocks[bk] || []).push(ib); }
    var reg = 0, hr = null;
    if (ibis.length >= 4) {
      var med = median(ibis), cv = 1.4826 * median(ibis.map(function (x) { return Math.abs(x - med); })) / med, off = 0;
      ibis.forEach(function (x) { if (Math.abs(x - med) > 0.2 * med) off++; });
      hr = 60 / med; reg = 1 - cv - 0.5 * off / ibis.length;
      if (hr < 40 || hr > 200) reg -= 0.5;
      var bh = [], jump = 0;
      Object.keys(blocks).map(Number).sort(function (x, z) { return x - z; }).forEach(function (key) { if (blocks[key].length >= 2) bh.push(60 / median(blocks[key])); });
      for (k = 1; k < bh.length; k++) jump = Math.max(jump, Math.abs(bh[k] - bh[k - 1]));
      reg -= Math.min(0.5, Math.max(0, jump - 15) / 60);
      reg = Math.max(0, Math.min(1, reg));
    }
    var rho = 0, lag, ad = Float64Array.from(D.acc), lpE = Math.min(ui.lp, 0.45 * FS), hpE = Math.min(ui.hp, lpE * 0.9);
    biquad(ad, ad, "hp", hpE); biquad(ad, ad, "lp", lpE);            // accelerometer through the SAME band-pass as the PPG (phase lags match)
    for (lag = 0; lag < 14; lag++) {
      var sxy = 0, sxx = 0, syy = 0;
      for (k = lag; k < n; k++) { var av = ad[k - lag], yv = y[k] - m; sxy += av * yv; sxx += av * av; syy += yv * yv; }
      if (sxx > 0 && syy > 0) rho = Math.max(rho, Math.abs(sxy) / Math.sqrt(sxx * syy));
    }
    return { score: conc + reg - rho * rho, conc: conc, reg: reg, snr: snr, hr: hr, rho: rho };
  }
  function optFmt(c) {
    return "HP " + c.hp.toFixed(2) + " Hz · LP " + c.lp.toFixed(1) + " Hz · Q " + Math.pow(10, c.q).toExponential(1) + " · R " + Math.pow(10, c.r).toPrecision(2) +
      (c.acc ? " · accel on: taps " + c.taps + ", Q_w " + Math.pow(10, c.qw).toExponential(0) + ", β " + c.beta : " · accel off");
  }
  function optimize() {
    if (OPT.running) return;
    var prev = {}, cfg = {}, cache = {}, evals = 0, MAXE = 360;
    OPT_KEYS.forEach(function (k) { prev[k] = ui[k]; cfg[k] = ui[k]; });
    cfg.bp = true; cfg.kf = true; cfg.hp = Math.min(0.9, Math.max(0.1, cfg.hp)); cfg.lp = Math.max(2.5, Math.min(10, cfg.lp));
    function evalCfg(c) {
      var key = OPT_KEYS.map(function (k) { return c[k]; }).join("|");
      if (cache[key]) return cache[key];
      var save = {}; OPT_KEYS.forEach(function (k) { save[k] = ui[k]; ui[k] = c[k]; });
      process(); var r = scoreNow(); OPT_KEYS.forEach(function (k) { ui[k] = save[k]; });
      evals++; return (cache[key] = r);
    }
    var before = evalCfg(prev);
    var cl = function (v, lo, hi) { return Math.max(lo, Math.min(hi, v)); };
    var near = function (step, lo, hi) { return function (c, k) { return [c[k] - step, c[k] + step].map(function (v) { return cl(Math.round(v * 1000) / 1000, lo, hi); }); }; };
    var dims = [
      { k: "hp", vals: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9], fine: near(0.05, 0.1, 0.9) },
      { k: "lp", vals: [2.5, 3, 3.5, 4, 5, 6, 8], fine: near(0.25, 2.5, 10) },
      { k: "q", vals: [-4, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, 0], fine: near(0.25, -4, 0) },
      { k: "r", vals: [-3, -2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1], fine: near(0.25, -3, 1) },
      { k: "acc", vals: [false, true], fine: function () { return []; } },
      { k: "taps", vals: [2, 3, 4, 5, 6, 8], when: true, fine: near(1, 1, 8) },
      { k: "qw", vals: [-7, -6, -5, -4, -3, -2], when: true, fine: near(0.5, -7, -1) },
      { k: "beta", vals: [0, 2, 5, 10, 20], when: true, fine: near(1, 0, 20) }
    ];
    var sweep = 0, di = 0, cand = null, ci = 0, bestV = null, bestR = null, changed = false;
    OPT.running = true; $("optGo").disabled = true; $("optCancel").style.display = ""; $("optUndo").style.display = "none";
    function note(msg) { $("optNote").textContent = msg; }
    function syncUi() {
      ["bp", "kf", "acc"].forEach(function (k) { $(k + "On").checked = ui[k]; });
      ["hp", "lp", "taps", "qw", "beta", "q", "r"].forEach(function (id) { $(id).value = ui[id]; });
    }
    function finish(cancelled) {
      OPT.running = false; OPT.timer = 0; $("optGo").disabled = false; $("optCancel").style.display = "none";
      if (cancelled) { note("Optimize cancelled; settings unchanged."); return; }
      var after = evalCfg(cfg);
      OPT.undo = prev; OPT_KEYS.forEach(function (k) { ui[k] = cfg[k]; });
      syncUi(); update();
      note("Optimized: " + optFmt(cfg) + " → beat regularity " + after.reg.toFixed(2) + ", SNR " + (after.snr >= 0 ? "+" : "") + after.snr.toFixed(1) + " dB (score " + after.score.toFixed(2) + " vs " +
        before.score.toFixed(2) + " before), on the whole 30 s (" + evals + " runs). Truth: HR " + (after.hr == null ? "--" : after.hr.toFixed(1)) + " vs true " + D.hr + " bpm" +
        (after.hr == null ? "" : " (error " + Math.abs(after.hr - D.hr).toFixed(1) + ", before " + (before.hr == null ? "--" : Math.abs(before.hr - D.hr).toFixed(1)) + ")") + ".");
      $("optUndo").style.display = "";
    }
    function tick() {
      OPT.timer = 0;
      if (!OPT.running) return;
      var t0 = performance.now();
      while (performance.now() - t0 < 20) {
        if (cand === null) {
          if (di >= dims.length) {
            if (sweep >= 2 || evals >= MAXE) return finish(false);
            sweep = (!changed && sweep < 2) ? 2 : sweep + 1; di = 0; changed = false; continue;
          }
          var d = dims[di];
          if (d.when && !cfg.acc) { di++; continue; }
          cand = sweep < 2 ? d.vals : d.fine(cfg, d.k); ci = 0; bestV = cfg[d.k]; bestR = evalCfg(cfg);
        }
        if (ci >= cand.length) { if (bestV !== cfg[dims[di].k]) { cfg[dims[di].k] = bestV; changed = true; } cand = null; di++; continue; }
        var c2 = Object.assign({}, cfg); c2[dims[di].k] = cand[ci++];
        var r = evalCfg(c2);
        if (r.score > bestR.score + 1e-4) { bestR = r; bestV = c2[dims[di].k]; }
        if (evals >= MAXE) ci = cand.length;
      }
      note("Optimizing… sweep " + (sweep + 1) + "/3 · " + evals + " runs · best score " + evalCfg(cfg).score.toFixed(2));
      OPT.timer = setTimeout(tick, 0);
    }
    note("Optimizing…"); OPT.timer = setTimeout(tick, 0);
    OPT.cancel = function () { if (OPT.timer) clearTimeout(OPT.timer); OPT.timer = 0; finish(true); };
  }
  $("optGo").onclick = optimize;
  $("optCancel").onclick = function () { if (OPT.running && OPT.cancel) OPT.cancel(); };
  $("optUndo").onclick = function () {
    if (!OPT.undo) return;
    OPT_KEYS.forEach(function (k) { ui[k] = OPT.undo[k]; });
    ["bp", "kf", "acc"].forEach(function (k) { $(k + "On").checked = ui[k]; });
    ["hp", "lp", "taps", "qw", "beta", "q", "r"].forEach(function (id) { $(id).value = ui[id]; });
    OPT.undo = null; $("optUndo").style.display = "none"; $("optNote").textContent = "Restored the previous settings."; update();
  };

  [].forEach.call(document.querySelectorAll(".presets button"), function (bt) { bt.onclick = function () { setPreset(bt.getAttribute("data-p")); }; });
  [["bpOn", "bp"], ["accOn", "acc"], ["kfOn", "kf"]].forEach(function (p) { $(p[0]).addEventListener("change", function () { ui[p[1]] = this.checked; update(); }); });
  ["hp", "lp", "taps", "qw", "beta", "q", "r"].forEach(function (id) { $(id).addEventListener("input", function () { ui[id] = parseFloat(this.value); update(); }); });
  [["tRaw", "raw"], ["tAcc", "accT"], ["tArt", "art"], ["tFilt", "filt"], ["tBeat", "beats"]].forEach(function (p) {
    $(p[0]).addEventListener("change", function () { ui[p[1]] = this.checked; schedule(); });
  });
  $("zAll").onclick = function () { ui.span = LEN; ui.view0 = 0; labels(); schedule(); };
  $("z10").onclick = function () { ui.span = 10; ui.view0 = Math.min(ui.view0, LEN - 10); labels(); schedule(); };
  $("pan").addEventListener("input", function () { ui.view0 = parseFloat(this.value); schedule(); });
  window.addEventListener("resize", schedule);
  setPreset(ui.preset);
})();

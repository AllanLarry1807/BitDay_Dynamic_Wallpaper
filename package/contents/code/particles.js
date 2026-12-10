.pragma library
// BitDay — particles: everything small that moves on the top overlay canvas
// (rain, snow, hail, lightning flash + bolt, spring petals, summer dandelion seeds, autumn leaves,
// winter blowing powder and ice glints). No grass blades; wind on screen is left/right only.
//
//   particleContext(ctx) -> PC        once per minute: all hashing, counts, palettes, budgets
//   particleRects(PC, tSec) -> {rects:[{x,y,w,h,r,g,b,a}], flash 0..1, bolt:[rects]|null}
//                                      per frame (15 fps): closed-form arithmetic only
//   activeLevel(PC) -> 0 | 1          0 = nothing will ever be drawn with this PC (QML stops its timer)
//
// ctx = { W, H, L?, wx (constrained vector: sky, precip, snowFrac, hailFrac, fog, storm, wind, windDir, gust,
//         snowGround, temp), season {spring,summer,autumn,winter}, light [r,g,b],
//         windScreen {lateral ±1, away 0}, trees [{x,y,w,h}] (crown boxes), temp, sunAlt, seed,
//         optional: flowers [{x,y}] (petal sources), facingSouth (only used when windScreen is missing) }
// `light` should be the same multiplier the ground/vegetation receive (time of day × weather dimming).
// Wind: every family moves / slants toward the SAME side, sign(lateral) (+1 = right), with a speed
// and a slant from the wind strength only (rain vertical in calm air); `away` is ignored (no perspective).
//
// Every particle lives in its own cycle: k = floor((t + off_i) / period_i), age u = t + off_i − k·period_i,
// with periods that never depend on the weather. Spawn positions are re-hashed per cycle, so a new
// PC (minute) can only nudge particles by Δspeed·age (never a teleport proportional to t), and gust
// pulses gate whole cycles (no mid-flight popping). Pools are index-stable: particle i's constants depend
// only on (i, kind, seed); the weather only changes how many indices are live, so rain/snow/hail
// cross-fade by counts and never flip.
// Conventions: .pragma library, ES2017 for the Qt 6.8 V4 engine, seeded integer hash only, no module state.

var BAND = 58, REF_AREA = 480 * 270, BUDGET = 300;
var BUDGET_PRECIP = 400;   // rects/frame at 480×270 when precipitation is the only animation
var TAU = Math.PI * 2;
var GW1 = TAU / 7.3, GW2 = TAU / 2.9;          // gust pulsation (rad/s)

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function lerp(a, b, t) { return a + (b - a) * t; }
function smooth(e0, e1, v) { var t = clamp((v - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }
function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
// deterministic 0..1 from three integers (32-bit safe for huge cycle indices)
function hash(a, b, c) {
    var h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul((b | 0) ^ 0x5bd1e995, 0x165667b1) ^ Math.imul(c | 0, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}
function layout(W, H) {
    var horizonY = H - BAND;
    return { W: W, H: H, horizonY: horizonY, skyH: horizonY, yScale: Math.max(40, horizonY - 20), xScale: W * 0.0036 };
}
// Duplicated from weather.js only as a fallback when ctx.windScreen is missing): the 16-point sector
// of the direction the wind comes FROM; N…SSE (0..7) → everything moves toward the west, S…NNW (8..15) → east.
// Facing south (northern hemisphere) west is on the RIGHT (+1); facing north it is on the left.
function windScreenLocal(dir, facingSouth) {
    var d = +dir;
    if (!isFinite(d)) d = 270;
    var idx = ((Math.round(d / 22.5) % 16) + 16) % 16;
    var west = idx <= 7 ? 1 : -1;
    return { lateral: facingSouth === false ? -west : west, away: 0 };
}
// colour × light; `lift` keeps bright particles (snow, ice) faintly visible at night
function lit(c, light, lift) {
    lift = lift || 0;
    return [Math.round(clamp(c[0] * Math.min(1.1, light[0] + lift), 0, 255)),
            Math.round(clamp(c[1] * Math.min(1.1, light[1] + lift), 0, 255)),
            Math.round(clamp(c[2] * Math.min(1.1, light[2] + lift), 0, 255))];
}

// ------------------------------------------------------------------ gusts
// speed multiplier m(t) = 1 + ga·(0.65 sin(w1 t + p1) + 0.35 sin(w2 t + p2)) and its integral G(t):
// a particle born at t−u has travelled v·(G(t) − G(t−u)) — exact, so gusts accelerate everything
// smoothly and coherently without per-instance state.
function gustM(PC, t) { return 1 + PC.ga * (0.65 * Math.sin(GW1 * t + PC.gp1) + 0.35 * Math.sin(GW2 * t + PC.gp2)); }
function gustG(PC, t) { return t - PC.ga * (0.65 / GW1 * Math.cos(GW1 * t + PC.gp1) + 0.35 / GW2 * Math.cos(GW2 * t + PC.gp2)); }
// spawn gate for a cycle: density pulse (bursts with the gusts)
function pulse(PC, t) {
    return 1 + PC.gpulse * (0.65 * Math.sin(GW1 * t + PC.gp1) + 0.35 * Math.sin(GW2 * t + PC.gp2));
}

// ------------------------------------------------------------------ context (per minute)
// rain trail patterns: [slope, runs, run length, horizontal runs]
var RAIN_Q = [[0, 1, 0, 0], [1 / 3, 2, 3, 0], [0.5, 3, 2, 0], [1, 4, 1, 0], [2, 3, 2, 1]];
function rainQuant(s) { var a = s < 0 ? -s : s; return a < 0.17 ? 0 : (a < 0.4 ? 1 : (a < 0.9 ? 2 : (a < 1.6 ? 3 : 4))); }
var LEAF_BIG_W = [2, 3, 1, 2], LEAF_BIG_H = [2, 1, 2, 1];
var KIND = { rain: 1, snow: 2, hail: 3, petal: 4, seed: 5, leaf: 6, powder: 7, glint: 8 };

function particleContext(ctx) {
    ctx = ctx || {};
    var W = Math.max(1, num(ctx.W, 480) | 0), H = Math.max(1, num(ctx.H, 270) | 0);
    var L = ctx.L || layout(W, H), hY = L.horizonY;
    var wx = ctx.wx || {};
    var seed = num(ctx.seed, 1) | 0;
    var light = (ctx.light && ctx.light.length >= 3) ? [num(ctx.light[0], 1), num(ctx.light[1], 1), num(ctx.light[2], 1)] : [1, 1, 1];
    var s = ctx.season || {}, sp = Math.max(0, num(s.spring, 0)), su = Math.max(0, num(s.summer, 0)),
        au = Math.max(0, num(s.autumn, 0)), wi = Math.max(0, num(s.winter, 0)), st = sp + su + au + wi;
    var season = st > 0 ? { spring: sp / st, summer: su / st, autumn: au / st, winter: wi / st } : { spring: 0, summer: 1, autumn: 0, winter: 0 };
    var wind = clamp(num(wx.wind, 0.15), 0, 1), gust = clamp(num(wx.gust, 0.2), 0, 1);
    var ws = ctx.windScreen || windScreenLocal(num(wx.windDir, 270), ctx.facingSouth !== false);
    var lateral = num(ws.lateral, 1) < 0 ? -1 : 1;           // the side only (±1); the speed comes from `wind`
    var precip = clamp(num(wx.precip, 0), 0, 1);
    var snowF = clamp(num(wx.snowFrac, 0), 0, 1), hailF = clamp(num(wx.hailFrac, 0), 0, 1);
    if (snowF + hailF > 1) { var nf = snowF + hailF; snowF /= nf; hailF /= nf; }
    var rainA = precip * (1 - snowF - hailF), snowA = precip * snowF, hailA = precip * hailF;
    var storm = clamp(num(wx.storm, 0), 0, 1), fog = clamp(num(wx.fog, 0), 0, 1);
    var snowGround = clamp(num(wx.snowGround, 0), 0, 1);
    var temp = num(ctx.temp, num(wx.temp, 10)), sunAlt = num(ctx.sunAlt, 30);
    var sky = clamp(num(wx.sky, 0), 0, 4);                    // continuous sky level (0 = clear … 4 = overcast)
    var area = W * H / REF_AREA, B = Math.max(20, Math.round(BUDGET * area));

    var PC = { W: W, H: H, hY: hY, B: B, seed: seed, light: light, groups: [], storm: storm, active: false,
               wind: wind, lateral: lateral,
               ga: 0, gpulse: 0, gp1: hash(seed, 11, 3) * TAU, gp2: hash(seed, 12, 3) * TAU };
    // wind particles fade in strictly above 0.15 (CLEAR() has exactly 0.15: nothing then)
    var dens = clamp((wind - 0.15) / 0.55, 0, 1);
    PC.ga = 0.55 * gust * clamp(wind / 0.3, 0, 1);         // speed modulation by gusts
    PC.gpulse = 0.6 * gust;                                 // density bursts
    var burst = 1 + PC.gpulse;                              // pool head-room for the bursts
    var drift = 4 + 6 * wind;                                  // small random lateral jitter (± around the wind motion)
    var gTop = hY + 19, gBot = H - 2;                       // ground rows (below the grass outline)

    var used = 0, i;

    // ---------------- seasonal wind particles
    var trees = (ctx.trees || []).filter(function (t) { return t && t.w > 2 && t.h > 2; });
    var flowers = ctx.flowers || [];
    var windPx = lateral * wind;                               // × per-kind speed (px/s at wind 1)
    var seasonalBudget = Math.round(110 * area);
    var wet = 1 - 0.85 * smooth(0.05, 0.5, precip);           // rain keeps petals, seeds and leaves down
    var want = {
        petal: dens * season.spring * 80 * area * wet,
        seed: dens * season.summer * 40 * area * wet,
        leaf: dens * season.autumn * 70 * area * wet,
        // winter powder: like petals / seeds / leaves, from the season and the wind (not from the snowfall); rain keeps it down
        powder: dens * season.winter * 55 * area * (1 - 0.85 * smooth(0.05, 0.5, rainA)),
        glint: 0
    };
    // ice glints: cold and clear (wind independent); dimmer count at night
    var cold = Math.max(clamp((-1 - temp) / 3 + 0.5, 0, 1) * (temp < -1 ? 1 : 0), clamp((season.winter - 0.6) / 0.25, 0, 1));
    // clear sky: full up to sky 0.75 (a few cirrus), gone from 1.75 (cumulus, level 3+)
    var clear = (1 - smooth(0.75, 1.75, sky)) * (1 - smooth(0.02, 0.08, precip)) * (1 - smooth(0.25, 0.5, fog));
    want.glint = cold * clear * (0.35 + 0.65 * clamp((sunAlt + 4) / 10, 0, 1)) * 40 * area;
    var rectsPer = { petal: 1.2, seed: 1.3, leaf: 1, powder: 1.5, glint: 1.6 };
    var tot = 0, k2;
    for (k2 in want) tot += want[k2] * rectsPer[k2];
    var sScale = tot > seasonalBudget ? seasonalBudget / tot : 1;

    function extA(v, d, perAvg) { return 1 + (Math.abs(v) * (1 + PC.ga) + d * 0.5) * perAvg / W; }
    if (want.petal * sScale >= 0.5) {
        var gp = airGroup(KIND.petal, want.petal * sScale, burst, seed + 1000, 4.5, 5, trees, 0.55, flowers, 0.2, extA(windPx * 60, drift, 7));
        gp.pal = [lit([255, 183, 207], light), lit([255, 214, 226], light), lit([255, 246, 248], light), lit([240, 140, 175], light)];
        gp.alpha = 1; gp.vx = windPx * 60; gp.drift = drift; gp.vy0 = 6; gp.vy1 = 7; gp.flut = 2.5; gp.yLo = Math.round(hY * 0.45); gp.yHi = hY + 20;
        finishAir(gp, W, gTop, gBot, seed + 1000);
        PC.groups.push(gp); used += gp.live * rectsPer.petal;
    }
    if (want.seed * sScale >= 0.5) {
        var gs = airGroup(KIND.seed, want.seed * sScale, burst, seed + 2000, 8, 6, [], 0, flowers, 0.25, extA(windPx * 32, drift * 0.6, 11));
        gs.pal = [lit([250, 250, 240], light, 0.08), lit([214, 218, 214], light, 0.08)];
        gs.alpha = 1; gs.vx = windPx * 32; gs.drift = drift * 0.6; gs.vy0 = -1.5; gs.vy1 = 2.5; gs.flut = 1.5; gs.yLo = hY - 90; gs.yHi = hY + 34;
        finishAir(gs, W, gTop, gBot, seed + 2000);
        PC.groups.push(gs); used += gs.live * rectsPer.seed;
    }
    if (want.leaf * sScale >= 0.5) {
        var gl = airGroup(KIND.leaf, want.leaf * sScale, burst, seed + 3000, 4, 5, trees, 0.5, [], 0, extA(windPx * 85, drift * 1.2, 6.5));
        gl.pal = [lit([232, 124, 36], light), lit([206, 64, 42], light), lit([240, 196, 58], light), lit([150, 92, 46], light), lit([190, 90, 30], light)];
        gl.alpha = 1; gl.vx = windPx * 85; gl.drift = drift * 1.2; gl.vy0 = 11; gl.vy1 = 11; gl.flut = 3.5; gl.yLo = Math.round(hY * 0.4); gl.yHi = hY + 24;
        finishAir(gl, W, gTop, gBot, seed + 3000);
        PC.groups.push(gl); used += gl.live * rectsPer.leaf;
    }
    if (want.powder * sScale >= 0.5) {
        var gw = airGroup(KIND.powder, want.powder * sScale, burst, seed + 4000, 1.4, 1.6, [], 0, [], 0, extA(windPx * 150, drift * 1.5, 2.2));
        gw.pal = [lit([255, 255, 255], light, 0.2), lit([246, 250, 255], light, 0.2)];
        // streaks skim the snow and are blown off the shore over the sea band (where they show best)
        gw.alpha = 0.9; gw.vx = windPx * 150; gw.drift = drift * 1.5; gw.vy0 = -1; gw.vy1 = 2; gw.flut = 0.6; gw.yLo = hY + 9; gw.yHi = gBot; gw.fade = 0.35;
        finishAir(gw, W, gTop, gBot, seed + 4000);
        PC.groups.push(gw); used += gw.live * rectsPer.powder;
    }
    if (want.glint * sScale >= 0.5) {
        var gg = mkGroup(KIND.glint, Math.max(1, Math.round(want.glint * sScale)));
        gg.pal = [lit([255, 255, 255], light, 0.3), lit([150, 218, 255], light, 0.3), lit([255, 232, 160], light, 0.3)];
        gg.alpha = 1; gg.live = gg.n;
        gg.vx = windPx * 10;
        for (i = 0; i < gg.n; i++) {
            gg.per[i] = 1.4 + 2.6 * hash(i, 1, seed + 5000);
            gg.off[i] = hash(i, 2, seed + 5000) * gg.per[i];
            gg.s[i] = hash(i, 3, seed + 5000) < 0.6 ? 1 : 0;      // 1 = on the ground, 0 = diamond dust in the air
            gg.c[i] = hash(i, 4, seed + 5000) < 0.6 ? 1 : 2;      // prismatic tint of the arms (visible on snow)
        }
        gg.yAirLo = Math.max(0, hY - 70); gg.yAirHi = hY + 8; gg.gTop = gTop; gg.gBot = gBot;
        PC.groups.push(gg); used += gg.n * rectsPer.glint * 0.3;   // each glint is lit ~30 % of its cycle
    }

    // ---------------- precipitation: whatever budget is left (≥ 55 %), filled ∝ precip^0.7 so that light
    // rain, rain and heavy rain stay distinct even when slanted trails cost 3–4 rects per drop
    // precipitation alone, or heavy precipitation: the bigger budget
    if (precip > 0.003 && (used === 0 || precip >= 0.3)) { B = Math.max(B, Math.round(BUDGET_PRECIP * area)); PC.B = B; }
    var precipBudget = Math.max(Math.round(B * 0.55), B - Math.round(used));
    var slope = lateral * 1.4 * wind;                           // dx/dy of the rain trails (bottom → +lateral); calm → vertical
    var rq = rainQuant(slope), rqs = slope < 0 ? -1 : 1;
    var qslope = rqs * RAIN_Q[rq][0];                             // quantized: pixel-art line ratios
    var rRects = rq === 0 ? 1 : RAIN_Q[rq][1] + 0.34;
    var inten = precip > 0 ? Math.pow(precip, 0.7) / precip : 0;   // per unit of each type's amount
    var wantRain = precipBudget * inten * rainA / rRects, wantSnow = precipBudget * inten * snowA,
        wantHail = precipBudget * inten * hailA / 1.1;
    var pScale = 1;
    if (wantRain * pScale >= 0.5) {
        var gr = mkGroup(KIND.rain, 0);
        var D = Math.abs(qslope) * (H + 40);
        gr.n = gr.live = Math.max(1, Math.round(wantRain * pScale * (W + D) / W));
        allocArrays(gr);
        gr.slope = qslope; gr.q = rq; gr.sg = rqs; gr.ext = D;
        gr.pal = [lit([170, 190, 225], light, 0.3), lit([205, 220, 245], light, 0.3)];
        for (var c = 0; c < 2; c++) for (var j = 0; j < 3; j++) gr.pal[c][j] = Math.min(255, gr.pal[c][j] + 14);
        gr.alpha = Math.round((0.55 + 0.3 * rainA) * 100) / 100;
        gr.len = 3 + Math.round(2 * rainA);
        for (i = 0; i < gr.n; i++) {
            gr.vy[i] = 160 + 80 * hash(i, 1, seed + 6000);
            gr.per[i] = (H + 40) / gr.vy[i];
            gr.off[i] = hash(i, 2, seed + 6000) * gr.per[i];
            gr.s[i] = Math.floor(hash(i, 3, seed + 6000) * 3);   // trail length jitter 0..2
            gr.c[i] = hash(i, 4, seed + 6000) < 0.65 ? 0 : 1;
        }
        PC.groups.push(gr);
    }
    if (wantSnow * pScale >= 0.5) {
        var gn = mkGroup(KIND.snow, 0);
        gn.vx = lateral * wind * 60; gn.drift = 3 + 4 * wind;
        var maxPer = (H + 20) / 11;
        var Dn = (Math.abs(gn.vx) * (1 + PC.ga) + gn.drift) * maxPer;
        gn.n = gn.live = Math.max(1, Math.round(wantSnow * pScale * Math.min(3, (W + Dn * 0.5) / W)));
        allocArrays(gn);
        gn.pal = [lit([246, 249, 255], light, 0.3), lit([222, 230, 244], light, 0.3)];
        gn.alpha = 0.92;
        var bigP = 0.12 + 0.18 * snowA;
        for (i = 0; i < gn.n; i++) {
            gn.vy[i] = 11 + 15 * hash(i, 1, seed + 7000);
            gn.per[i] = (H + 20) / gn.vy[i];
            gn.off[i] = hash(i, 2, seed + 7000) * gn.per[i];
            gn.s[i] = hash(i, 3, seed + 7000) < bigP ? 2 : 1;
            gn.c[i] = hash(i, 4, seed + 7000) < 0.7 ? 0 : 1;
            gn.ph[i] = hash(i, 5, seed + 7000) * TAU;
            gn.dr[i] = (hash(i, 6, seed + 7000) * 2 - 1);
            gn.fa[i] = 1.2 + 2.3 * hash(i, 7, seed + 7000);          // flutter amplitude px
            gn.fw[i] = 0.8 + 1.4 * hash(i, 8, seed + 7000);          // flutter rad/s
        }
        PC.groups.push(gn);
    }
    if (wantHail * pScale >= 0.5) {
        var gh = mkGroup(KIND.hail, 0);
        gh.slope = slope * 0.45;
        var Dh = Math.abs(gh.slope) * H;
        gh.n = gh.live = Math.max(1, Math.round(wantHail * pScale * (W + Dh) / W));
        allocArrays(gh);
        gh.ext = Dh;
        gh.pal = [lit([236, 244, 255], light, 0.25), lit([200, 216, 236], light, 0.25)];
        gh.alpha = 1;
        gh.bdir = wind > 0.1 ? lateral : 0;                         // bounce downwind (calm: either way)
        for (i = 0; i < gh.n; i++) {
            gh.vy[i] = 240 + 70 * hash(i, 1, seed + 8000);
            var ground = hash(i, 2, seed + 8000) < 0.8;
            gh.gy[i] = ground ? Math.round(gTop + hash(i, 3, seed + 8000) * (gBot - gTop)) : Math.round(hY + 2 + hash(i, 3, seed + 8000) * 12);
            gh.s[i] = hash(i, 4, seed + 8000) < 0.12 ? 2 : 1;
            gh.c[i] = hash(i, 5, seed + 8000) < 0.7 ? 0 : 1;
            gh.tf[i] = (gh.gy[i] + 6) / gh.vy[i];
            gh.bd[i] = ground ? 0.26 + 0.12 * hash(i, 6, seed + 8000) : 0;
            gh.fa[i] = 2 + Math.floor(hash(i, 7, seed + 8000) * 3);  // bounce height px
            gh.per[i] = gh.tf[i] + gh.bd[i] + 0.05 + 0.25 * hash(i, 8, seed + 8000);
            gh.off[i] = hash(i, 9, seed + 8000) * gh.per[i];
            gh.dr[i] = hash(i, 10, seed + 8000) < 0.5 ? -1 : 1;
        }
        PC.groups.push(gh);
    }

    // ---------------- lightning
    calibrate(PC);

    // a wallpaper storm, not a strobe: ≈ 2.5 strike clusters per minute at storm 1 (0.8 of the
    // slots of 19.2/storm s), full-screen flash ≤ 0.25 by day / ≤ 0.35 at night, ~35 % sheet-only strikes
    PC.stormOn = storm > 0.05;
    PC.flashPeriod = 19.2 / Math.max(0.1, storm);
    PC.flashProb = 0.8;
    PC.flashMax = lerp(0.25, 0.35, clamp(-sunAlt / 8, 0, 1)) * (0.55 + 0.45 * storm);

    PC.active = PC.stormOn || PC.groups.length > 0;
    return PC;
}

// The estimates above ignore culling, gust bursts and partial cycles: measure the real demand on a
// few deterministic sample frames and shrink the pools (tail indices only, so still index-stable) until
// the mean uses ≤ 90 % of the budget and the worst sample fits (was 85 %; heavy rain looked like drizzle). The hard cap in particleRects then
// almost never truncates (truncation would make the last group's particles blink).
function calibrate(PC) {
    var B = PC.B, NS = 10;
    for (var it = 0; it < 3; it++) {
        var mean = 0, mx = 0;
        for (var k = 0; k < NS; k++) {
            var t = 1000.37 + k * 0.731 + it * 0.113, out = [];
            var Gt = gustG(PC, t), mt = gustM(PC, t);
            for (var gi = 0; gi < PC.groups.length; gi++) drawGroup(PC, PC.groups[gi], t, Gt, mt, out, 1e9, 0, PC.groups[gi].n);
            mean += out.length; if (out.length > mx) mx = out.length;
        }
        mean /= NS;
        var f = Math.min(1, 0.9 * B / Math.max(1, mean), 0.97 * B / Math.max(1, mx));
        if (f >= 0.995) return;
        for (gi = 0; gi < PC.groups.length; gi++) {
            var g = PC.groups[gi];
            g.n = Math.max(1, Math.floor(g.n * f));
        }
    }
}

function mkGroup(kind, n) {
    var g = { kind: kind, n: n, live: n, pal: null, alpha: 1 };
    allocArrays(g);
    return g;
}
function allocArrays(g) {
    var n = g.n;
    g.x = new Float32Array(n); g.y = new Float32Array(n); g.per = new Float32Array(n); g.off = new Float32Array(n);
    g.vy = new Float32Array(n); g.ph = new Float32Array(n); g.dr = new Float32Array(n); g.fa = new Float32Array(n);
    g.fw = new Float32Array(n); g.gy = new Float32Array(n); g.tf = new Float32Array(n); g.bd = new Float32Array(n);
    g.s = new Uint8Array(n); g.c = new Uint8Array(n); g.src = new Uint8Array(n); g.ti = new Int16Array(n);
}
// airborne seasonal pool: `want` particles on average, pool head-room for gust bursts.
// src: 0 = across (spawned anywhere upwind), 1 = from a tree crown, 2 = from the flowers / grass
// extA: how much wider than the screen the upwind spawn range of 'across' particles is (they spend
// only ~1/extA of their life on screen, so their pool and spawn probability are scaled up).
function airGroup(kind, want, burst, salt, perMin, perRange, trees, pTree, flowers, pFlower, extA) {
    if (!trees.length) pTree = 0;
    var fA = Math.max(0, 1 - pTree - pFlower);
    var n = Math.max(1, Math.ceil(want * burst * (1 - fA + fA * extA)));
    var g = mkGroup(kind, n);
    g.live = want;                                   // average number on screen (budget estimate)
    g.prob = Math.min(1, want / n);                  // per-cycle spawn probability before the gust pulse
    g.probA = Math.min(1, want * extA / n);          // same for the 'across' particles
    g.trees = trees; g.flowers = flowers; g.salt = salt;
    for (var i = 0; i < n; i++) {
        g.per[i] = perMin + perRange * hash(i, 1, salt);
        g.off[i] = hash(i, 2, salt) * g.per[i];
        var h = hash(i, 3, salt);
        g.src[i] = (trees.length && h < pTree) ? 1 : (h < pTree + pFlower ? 2 : 0);
        g.vy[i] = hash(i, 4, salt);       // normalized, scaled in finishAir
        g.ph[i] = hash(i, 5, salt) * TAU;
        g.dr[i] = hash(i, 6, salt) * 2 - 1;
        g.fw[i] = 1.6 + 2.2 * hash(i, 7, salt);
        g.c[i] = Math.floor(hash(i, 8, salt) * 8);
        g.s[i] = Math.floor(hash(i, 9, salt) * 256);
    }
    return g;
}
function finishAir(g, W, gTop, gBot, salt) {
    g.W = W; g.gTop = gTop; g.gBot = gBot;
    for (var i = 0; i < g.n; i++) g.vy[i] = g.vy0 + g.vy1 * g.vy[i];
    // horizontal extent covered during a life → spawn range extension upwind
    var maxPer = 0;
    for (i = 0; i < g.n; i++) if (g.per[i] > maxPer) maxPer = g.per[i];
    g.maxPer = maxPer;
}

// ------------------------------------------------------------------ per frame
function push(out, x, y, w, h, col, a) {
    out.push({ x: x, y: y, w: w, h: h, r: col[0], g: col[1], b: col[2], a: a });
}
// opts.cb: cumulonimbus base boxes on screen this tick [{x0, x1, y}] (scene.js, from the cumulonimbus sprites); a bolt
// starts under one of them, and with none on screen every strike is a sheet flash (no bolt out of blue sky)
function particleRects(PC, tSec, opts) {
    var out = [], t = num(tSec, 0);
    if (!PC || !PC.active) return { rects: out, flash: 0, bolt: null };
    var cap = PC.B, Gt = gustG(PC, t), mt = gustM(PC, t);
    for (var gi = 0; gi < PC.groups.length && out.length < cap; gi++) {
        var g = PC.groups[gi];
        drawGroup(PC, g, t, Gt, mt, out, cap, 0, g.n);
    }
    if (out.length > cap) out.length = cap;
    var fl = PC.stormOn ? lightning(PC, t, opts && opts.cb) : null;
    return { rects: out, flash: fl ? fl.flash : 0, bolt: fl ? fl.bolt : null };
}

function drawGroup(PC, g, t, Gt, mt, out, cap, i0, i1) {
    switch (g.kind) {
        case KIND.rain: drawRain(PC, g, t, mt, out, cap, i0, i1); break;
        case KIND.snow: drawSnow(PC, g, t, Gt, out, cap, i0, i1); break;
        case KIND.hail: drawHail(PC, g, t, out, cap, i0, i1); break;
        case KIND.glint: drawGlints(PC, g, t, out, cap, i0, i1); break;
        default: drawAir(PC, g, t, Gt, out, cap, i0, i1); break;
    }
}
function cycleOf(t, per, off) {
    var tt = t + off, k = Math.floor(tt / per);
    return { k: k, u: tt - k * per };
}

function drawRain(PC, g, t, mt, out, cap, i0, i1) {
    var W = PC.W, H = PC.H, slope = g.slope, q = g.q, sg = g.sg, Q = RAIN_Q[q];
    var lo = slope > 0 ? -g.ext : 0, span = W + g.ext;
    for (var i = i0; i < i1 && out.length < cap; i++) {
        var cy = cycleOf(t, g.per[i], g.off[i]);
        var vy = g.vy[i], u = cy.u;
        var xs = lo + hash(i, cy.k, PC.seed + 61) * span;
        var x1 = Math.round(xs + slope * vy * u), y1 = Math.round(-20 + vy * u);   // head = bottom of the trail
        if (y1 < 0 || y1 - 8 >= H || x1 < -8 || x1 >= W + 8) continue;
        var col = g.pal[g.c[i]], a = g.alpha, j;
        if (q === 0) {                                     // vertical streak
            var len = g.len + g.s[i];
            if (x1 >= 0 && x1 < W) push(out, x1, y1 - len + 1, 1, len, col, a);
            continue;
        }
        var runs = Q[1] + (g.s[i] === 2 ? 1 : 0), rl = Q[2];
        if (!Q[3]) {                                       // steps of 1×rl going up and back upwind
            for (j = 0; j < runs; j++) {
                var xx = x1 - j * sg, yb = y1 - (j + 1) * rl + 1;
                if (xx >= 0 && xx < W && yb < H && yb + rl > 0) push(out, xx, yb, 1, rl, col, a);
            }
        } else {                                           // very slanted: rows of 2×1
            for (j = 0; j < runs; j++) {
                var yy = y1 - j, xa = sg > 0 ? x1 - 2 * j - 1 : x1 + 2 * j;
                if (yy >= 0 && yy < H && xa + 2 > 0 && xa < W) push(out, xa, yy, 2, 1, col, a);
            }
        }
    }
}

function drawSnow(PC, g, t, Gt, out, cap, i0, i1) {
    var W = PC.W, H = PC.H;
    for (var i = i0; i < i1 && out.length < cap; i++) {
        var cy = cycleOf(t, g.per[i], g.off[i]), u = cy.u;
        var dG = Gt - gustG(PC, t - u);
        var vd = g.dr[i] * g.drift;
        var tot = g.vx * g.per[i] + vd * g.per[i];
        var lo = Math.min(0, -tot) - 8, span = W + Math.abs(tot) + 16;
        var xs = lo + hash(i, cy.k, PC.seed + 71) * span;
        var x = xs + g.vx * dG + vd * u + g.fa[i] * Math.sin(g.fw[i] * u + g.ph[i]);
        var y = -8 + g.vy[i] * u + 0.8 * Math.sin(g.fw[i] * 1.7 * u + g.ph[i]);
        var xi = Math.round(x), yi = Math.round(y), s = g.s[i];
        if (xi + s <= 0 || xi >= W || yi + s <= 0 || yi >= H) continue;
        push(out, xi, yi, s, s, g.pal[g.c[i]], g.alpha);
    }
}

function drawHail(PC, g, t, out, cap, i0, i1) {
    var W = PC.W, H = PC.H, slope = g.slope;
    var lo = slope > 0 ? -g.ext : 0, span = W + g.ext;
    for (var i = i0; i < i1 && out.length < cap; i++) {
        var cy = cycleOf(t, g.per[i], g.off[i]), u = cy.u;
        var xs = lo + hash(i, cy.k, PC.seed + 81) * span, s = g.s[i], col = g.pal[g.c[i]];
        var tf = g.tf[i], vy = g.vy[i];
        if (u < tf) {
            var y = Math.round(-6 + vy * u), x = Math.round(xs + slope * vy * u);
            if (y > g.gy[i]) y = g.gy[i];
            var hh = 3;                                       // motion-streaked pellet: 1×3 / 2×3
            if (x + s <= 0 || x >= W || y < 0 || y - hh + 1 >= H) continue;
            push(out, x, y - hh + 1, s, hh, col, g.alpha);
        } else if (u < tf + g.bd[i]) {
            var f = (u - tf) / g.bd[i], bx = Math.round(xs + slope * vy * tf), up;
            var dir = g.bdir || g.dr[i];
            if (f < 0.7) { var a = f / 0.7; up = Math.round(g.fa[i] * 4 * a * (1 - a)); }
            else { var b2 = (f - 0.7) / 0.3; up = Math.round(4 * b2 * (1 - b2)); }
            bx += Math.round(dir * (1 + g.fa[i] * 0.6) * f);
            if (bx + s <= 0 || bx >= W) continue;
            push(out, bx, g.gy[i] - up - s + 1, s, s, col, g.alpha);
        }
    }
}

function drawGlints(PC, g, t, out, cap, i0, i1) {
    var W = PC.W;
    for (var i = i0; i < i1 && out.length < cap; i++) {
        var cy = cycleOf(t, g.per[i], g.off[i]), u = cy.u;
        if (u > 0.42) continue;                                  // dark for the rest of the cycle
        var hx = hash(i, cy.k, PC.seed + 91), hy = hash(i + 7777, cy.k, PC.seed + 91);
        var x, y;
        if (g.s[i]) { x = Math.floor(hx * W); y = Math.round(g.gTop + 1 + hy * (g.gBot - g.gTop - 1)); }
        else { x = Math.floor(hx * W + g.vx * u); y = Math.round(g.yAirLo + hy * (g.yAirHi - g.yAirLo)); }
        if (x < 0 || x >= W) continue;
        // air (diamond dust): white; ground: tinted arms + white core so they read on white snow
        var arm = g.s[i] ? g.pal[g.c[i]] : g.pal[0], ph = u / 0.42;
        if (ph < 0.3 || ph > 0.72) push(out, x, y, 1, 1, g.pal[0], 0.8);
        else {                                                   // sparkle: a small plus
            push(out, x - 1, y, 3, 1, arm, 1);
            push(out, x, y - 1, 1, 3, arm, 1);
            if (g.s[i]) push(out, x, y, 1, 1, g.pal[0], 1);
        }
    }
}

// petals, seeds, leaves, powder
function drawAir(PC, g, t, Gt, out, cap, i0, i1) {
    var W = PC.W, H = PC.H, kind = g.kind, trees = g.trees, nt = trees ? trees.length : 0;
    var fl = g.flowers, nf = fl ? fl.length : 0;
    for (var i = i0; i < i1 && out.length < cap; i++) {
        var per = g.per[i], cy = cycleOf(t, per, g.off[i]), u = cy.u, k = cy.k, ts = t - u;
        // gust-pulsed spawn gate for the whole cycle
        var src = g.src[i];
        if (hash(i, k, g.salt + 1) >= (src === 0 ? g.probA : g.prob) * pulse(PC, ts)) continue;
        var h1 = hash(i, k, g.salt + 2), h2 = hash(i, k, g.salt + 3), h3 = hash(i, k, g.salt + 4);
        var vd = g.dr[i] * g.drift, vx = g.vx;
        var tot = (Math.abs(vx) * (1 + PC.ga) + Math.abs(vd)) * per;
        var xs, ys, gy, fade0 = true;
        if (src === 1 && nt) {
            var tr = trees[Math.floor(h1 * nt) % nt];
            xs = tr.x + h2 * tr.w; ys = tr.y + h3 * tr.h * 0.85; fade0 = false;
            gy = clamp(tr.y + tr.h + 6 + hash(i, k, g.salt + 5) * 22, g.gTop, g.gBot);
        } else if (src === 2) {
            if (nf) { var fw = fl[Math.floor(h1 * nf) % nf]; xs = fw.x + (h2 - 0.5) * 4; ys = fw.y - 1; }
            else { xs = h1 * W; ys = g.gTop + 4 + h2 * (g.gBot - g.gTop - 4); }
            gy = Math.max(ys, g.gTop) + 2 + h3 * 10;
        } else {
            var dirv = vx + vd;
            xs = (dirv >= 0 ? -tot : 0) - 6 + h1 * (W + tot + 12);
            ys = g.yLo + h2 * (g.yHi - g.yLo);
            gy = g.gTop + h3 * (g.gBot - g.gTop);
            if (kind === KIND.powder) gy = ys;
        }
        var dG = Gt - gustG(PC, ts);
        var ph = g.ph[i], w = g.fw[i];
        var x = xs + vx * dG + vd * u, y, wR = 1, hR = 1, col = g.pal[g.c[i] % g.pal.length], a = g.alpha;
        if (kind === KIND.petal) {
            x += g.flut * Math.sin(w * u + ph);
            if (src === 2) y = ys - 7 * u + 1.6 * u * u;               // lifted from the flowers, then falls
            else y = ys + g.vy[i] * u + 1.5 * Math.sin(2 * w * u + ph);
            if (y > gy && u > 0.5) continue;                          // landed: gone
            if (Math.sin(w * 1.3 * u + ph) > 0.55) wR = 2;           // flutter: 1×1 ↔ 2×1
        } else if (kind === KIND.seed) {
            x += g.flut * Math.sin(w * 0.5 * u + ph);
            if (src === 2) y = ys - (3 + 4 * h3) * u + 1.2 * Math.sin(0.9 * u + ph);
            else y = ys + (g.vy[i]) * u * 0.5 + 3 * Math.sin(0.7 * u + ph);
        } else if (kind === KIND.leaf) {
            var vyl = g.vy[i], uLand = (gy - ys) / vyl;
            if (uLand > 0 && u > uLand) {                             // landed: skid along the ground, flat
                var xl = xs + vx * (gustG(PC, ts + uLand) - gustG(PC, ts)) + vd * uLand + g.flut * Math.sin(w * uLand + ph);
                x = xl + (vx * 0.35 + vd * 0.2) * (u - uLand);
                y = gy; wR = 2;
            } else {
                x += g.flut * Math.sin(w * u + ph);
                y = ys + vyl * u + 2 * Math.sin(2 * w * u + ph);
                var tum = Math.floor((w * 1.1 * u + ph) / 1.2) & 3;      // tumbling: small 2×1, 1×1, 1×2, 1×1
                if (g.s[i] & 1) { wR = LEAF_BIG_W[tum]; hR = LEAF_BIG_H[tum]; }   // big 2×2, 3×1, 1×2, 2×1
                else if (tum === 0) wR = 2; else if (tum === 2) hR = 2;
            }
        } else {                                                    // powder streak skimming the ground
            var spd = Math.abs(vx * gustM(PC, t) + vd);
            wR = 2 + Math.min(8, Math.round(spd * 0.06 + (g.s[i] & 3)));
            x += g.flut * Math.sin(w * u + ph);
            y = ys + g.vy[i] * u * 0.3 - 1.5 * Math.sin(Math.PI * u / per);
            if (vx + vd >= 0) x -= wR;                                // streak trails behind its head
            a = g.alpha * (0.7 + 0.3 * ((g.s[i] >> 4) & 1));
        }
        // fade in / out over ~0.6 s, quantized (pixel art: 3 alpha steps)
        var fd = g.fade || 0.6, fo = (per - u) / fd, fi = fade0 ? u / fd : 1;
        var fq = Math.min(1, fo, fi);
        if (fq < 1) { if (fq < 0.34) a *= 0.35; else if (fq < 0.67) a *= 0.7; }
        var xi = Math.round(x), yi = Math.round(y);
        if (xi + wR <= 0 || xi >= W || yi + hR <= 0 || yi >= H) continue;
        push(out, xi, yi, wR, hR, col, Math.round(a * 100) / 100);
        if (kind === KIND.powder && (g.s[i] & 2)) {                 // fainter tail behind the streak head
            var tx = vx + vd >= 0 ? xi - wR : xi + wR;
            if (tx + wR > 0 && tx < W) push(out, tx, yi, wR, 1, g.pal[1], Math.round(a * 40) / 100);
        }
        if (kind === KIND.seed && (g.s[i] & 1)) {                   // fluffy pappus pixel
            var side = Math.sin(w * u + ph) > 0 ? 1 : -1;
            if (xi + side >= 0 && xi + side < W && yi >= 1) push(out, xi + side, yi - 1, 1, 1, g.pal[1], Math.round(a * 55) / 100);
        }
    }
}

// ------------------------------------------------------------------ lightning
function lightning(PC, t, cb) {
    var P = PC.flashPeriod, k = Math.floor(t / P), u = t - k * P;
    if (hash(k, 1, PC.seed + 77) >= PC.flashProb) return null;
    var t0 = hash(k, 2, PC.seed + 77) * (P - 0.6), d = u - t0;
    if (d < 0 || d > 0.34) return null;
    var lv = 0;
    if (d < 0.07) lv = 1; else if (d >= 0.14 && d < 0.22) lv = 0.7; else if (d >= 0.27 && d < 0.31 && PC.storm > 0.45) lv = 0.45;
    if (lv === 0) return null;
    var base = null;
    if (cb && cb.length) {                                     // the strike's cloud: one cumulonimbus base on screen
        var bi = Math.floor(hash(k, 6, PC.seed + 77) * cb.length);
        base = cb[bi < cb.length ? bi : cb.length - 1];
        if (!(base && base.y < PC.hY - 4 && base.x1 > base.x0)) base = null;
    }
    var sheet = !base || hash(k, 3, PC.seed + 77) < 0.35;     // distant sheet lightning: flash only
    var flash = PC.flashMax * lv * (sheet ? 0.55 : 1);
    if (sheet) return { flash: flash, bolt: null };
    return { flash: flash, bolt: boltRects(PC, k, lv, base) };
}
function boltRects(PC, k, lv, base) {
    var W = PC.W, hY = PC.hY, s = PC.seed + 79, rects = [];
    var core = [255, 255, 240], halo = [206, 214, 255], a = lv >= 1 ? 1 : 0.85;
    var bx0 = Math.max(0, base.x0), bx1 = Math.min(W - 1, base.x1);
    var x0 = Math.round(bx0 + (bx1 - bx0) * hash(k, 4, s)), y0 = Math.max(0, Math.round(base.y));
    var sc = Math.max(1, hY / 212);                  // tall canvases: longer runs, same number of rects
    var forks = [];
    // jagged pixel-art stroke: vertical runs joined by short diagonal staircases that zig-zag
    function stroke(x, y, yEnd, salt, col, alpha, maxSeg, fork, d, flipP) {
        if (!d) d = hash(k, salt, s) < 0.5 ? -1 : 1;
        for (var seg = 0; seg < maxSeg && y < yEnd; seg++) {
            var len = Math.min(Math.round(((fork ? 3 : 1) + Math.floor(hash(k * 97 + seg, salt + 1, s) * (fork ? 7 : 3))) * sc), yEnd - y);
            rects.push({ x: x, y: y, w: 1, h: len, r: col[0], g: col[1], b: col[2], a: alpha });
            y += len;
            if (hash(k * 97 + seg, salt + 2, s) < flipP) d = -d;
            var m = 1 + Math.floor(hash(k * 97 + seg, salt + 3, s) * 3);
            for (var j = 0; j < m && y < yEnd; j++) { x += d; rects.push({ x: x, y: y, w: 1, h: 1, r: col[0], g: col[1], b: col[2], a: alpha }); y++; }
            if (fork && seg > 1 && forks.length < 2 && hash(k * 97 + seg, salt + 4, s) < 0.25) forks.push([x, y, -d]);
        }
    }
    stroke(x0, y0, hY, 10, core, a, 60, true, 0, 0.4);
    for (var f = 0; f < forks.length; f++) {
        var fx = forks[f][0], fy = forks[f][1];
        stroke(fx, fy, Math.min(hY, fy + 12 + Math.floor(hash(k, 30 + f, s) * 18)), 40 + f * 10, halo, a * 0.7, 8, false, forks[f][2], 0.15);
    }
    return rects;
}

function activeLevel(PC) { return (PC && PC.active) ? 1 : 0; }

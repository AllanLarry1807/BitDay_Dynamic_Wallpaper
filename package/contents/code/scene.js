.pragma library
// BitDay — scene orchestrator. No imports: the modules are injected
// as mods = {Renderer, Clouds, Events, Particles, Vegetation, Weather}.
//
//   createState() -> S                       per wallpaper instance (cloud drift, palette hysteresis, sprite cache)
//   minute(mods, A, S, P, W, H, nowMs) -> M  once per displayed minute = the stages below run back to back (node,
//                                            tests, "animations off")
//   beginMinute(mods, A, S, P, W, H, nowMs) -> job;  stepMinute(job) -> true when job.M is ready
//                                            QML: one stage per event-loop slice (1 background + rainbow, 2 fog +
//                                            cloud preparation, 3 nimbostratus deck (its noise field one band of
//                                            rows per call the first time, then the raster), 4 trees + aurora +
//                                            meteors + particles); keep drawing the previous M meanwhile
//   frameState(M, S, nowMs) -> F             every animation tick (cheap: positions only, no raster)
//       F.drift                              whole internal px of cloud drift (every cloud x is a function of it)
//       F.clouds  [{id, key, x, y, w, h, opacity, z, family}]   the cloud sprites on screen (clouds.js list()):
//                                            QML keeps one canvas per id, repaints it only when `key` changed
//                                            (cloudSprite(M, id, key)), moves it by x, eases opacity changes
//       F.deck    null | {x, w, h, key, opacity}   nimbostratus strip: drawn at x and x + w (M.deck = its raster)
//   nextCloudStep(M, nowMs) -> ms            time until F.drift changes (the animation timer sleeps until then)
//   frameLight(M, nowMs) -> {trees, aurora, meteors, particles}   the per-tick tail of frameState (QML fast ticks)
//   staticInstant(M, t0) -> ms               the first instant ≥ t0 outside a lightning flash (animations off)
//   composite(M, S, nowMs, out, opts) -> F   full RGBA frame in the exact QML z-order (node previews, "animations
//                                            off": once per minute at nowMs = staticInstant(M, M.t0)); the cloud
//                                            rasters are cached in S.sprites (QML pre-fills it with cacheSprite(),
//                                            one sprite per slice)
//
// z-order (bottom → top): 1 background (sky, stars, moon, sun, glows, rainbow, sea, terrain, snow, ground vegetation)
// · 2 aurora sprites · 3 meteor rects · 4 clouds (inside: cirrus 1 < deck 2 < cumulus 3.x < cumulonimbus 4.x, the
// sprite's own z) · 6.5 lightning bolt · 7 tree sprites · 8 fog · 9 particles (rects, flash).
//
// Wind: ONE screen side per minute, lateral = ±1 from Weather.windScreen(windDir, facingSouth) (an
// invalid direction keeps the last side). Clouds, rain / snow / hail slant, leaves / petals / seeds and the tree lean
// all receive this same sign. Clouds move horizontally only: driftPx integrates Clouds.driftRate(wx, lateral, W)
// (internal px/s, never 0: calm still drifts slowly) over REAL elapsed time; between minutes
// drift(t) = M.drift0 + M.rate·(t − M.t0). Everything on screen uses floor(drift): positions step by whole pixels.
//
// Time: P.date (ms or Date) is the displayed (possibly simulated) instant used for astronomy, aurora and meteor
// rates; nowMs is REAL time, used for the drift and every animation (particles, sway, meteors, aurora drift/shimmer).
// P = render_preview.scene()-like object: sunAlt, sunAz, maxAlt, minAlt, morning, hourAngle, moonAlt, moonAz,
// moonFraction, moonLimbAngle, facingSouth, season, seed, + weather (vector), date (ms), lat, lon,
// kp (number|null). P.vegetation === null or false disables trees and ground vegetation. P is not modified.
// Conventions: .pragma library, ES2017, deterministic, no module state (everything per instance lives in S).

var MAX_DT = 6 * 3600;          // s: longest real gap integrated into the drift in one go (suspend / clock jumps)
var FOG_PER_DRIFT = 0.5;        // fog bank phase (px) per px of cloud drift (the fog layer is per minute)
var BOLT_MIN = 28;              // px: lightning starts at least this far above the horizon (inside the dark base)
var CLOUD_Z = 4;                // z of the cloud layer in the sky stack (its children use the sprite's own z)
var OPACITY_EASE = 3;           // s: QML eases a cloud's opacity change (the level ramps once per minute)

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
function msOf(d, dflt) {
    if (typeof d === 'number' && isFinite(d)) return d;
    if (d && typeof d.getTime === 'function') return d.getTime();
    return dflt;
}
function hash01(a, b, c) {                       // deterministic 0..1
    var h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = h ^ (h >>> 16);
    return (h >>> 0) / 4294967296;
}
// a fresh state starts at a drift hashed from (seed, day): every start does not show the same cloud arrangement
function initialDrift(seed, dateMs) { return Math.floor(20000 * hash01(seed, Math.floor(dateMs / 86400000), 811)); }

function createState() {
    return { drift: 0, t0: null, rate: 0, lateral: 1, gen: 0, W: 0, H: 0, palKey: null, lastSnow: null, sprites: {} };
}

// advance the drift with the rate that was valid since the last minute (real elapsed time)
function advance(S, nowMs) {
    if (S.t0 === null || !isFinite(S.t0)) { S.t0 = nowMs; return; }
    var dt = (nowMs - S.t0) / 1000;
    if (dt > 0) S.drift += S.rate * (dt > MAX_DT ? MAX_DT : dt);
    S.t0 = nowMs;                                  // a clock going backwards just restarts the integration
}
function driftAt(M, nowMs) {
    var dt = (nowMs - M.t0) / 1000;
    dt = dt > 0 ? (dt > MAX_DT ? MAX_DT : dt) : 0;
    return M.drift0 + M.rate * dt;
}
function pixDrift(M, nowMs) { return Math.floor(driftAt(M, nowMs)); }
// ms until floor(drift) changes (≥ 1)
function nextCloudStep(M, nowMs) {
    var r = M.rate;
    if (!(Math.abs(r) > 1e-9)) return 1e9;
    var d = driftAt(M, nowMs), fr = d - Math.floor(d);
    var dist = r > 0 ? 1 - fr : (fr > 1e-9 ? fr : 1);
    return Math.max(1, Math.ceil(dist / Math.abs(r) * 1000) + 2);
}

// ---- stage 0: drift, wind side
function beginMinute(mods, A, S, P, W, H, nowMs) {
    var R = mods.Renderer, Wt = mods.Weather;
    W = Math.max(1, W | 0); H = Math.max(1, H | 0);
    nowMs = num(nowMs, 0);
    var J = { mods: mods, A: A, S: S, P: P, W: W, H: H, nowMs: nowMs, stage: 0, M: null };
    J.L = R.layout(W, H);
    J.wx = Wt.constrain(Wt.normalize(P.weather || {}));
    J.facingSouth = P.facingSouth !== false;
    J.seed = (P.seed | 0) || 1;
    J.dateMs = msOf(P.date, nowMs);
    if (S.W !== W || S.H !== H) { S.sprites = {}; S.W = W; S.H = H; }
    if (S.t0 === null || !isFinite(S.t0)) S.drift = initialDrift(J.seed, J.dateMs);
    advance(S, nowMs);
    var ws = Wt.windScreen(J.wx.windDir, J.facingSouth);
    var lat = ws.lateral > 0 ? 1 : (ws.lateral < 0 ? -1 : (S.lateral === -1 ? -1 : 1));   // invalid: keep the side
    S.lateral = lat;
    J.lateral = lat;
    J.ws = { lateral: lat, away: 0 };
    J.rate = mods.Clouds ? mods.Clouds.driftRate(J.wx, lat, W) : 0;
    S.rate = J.rate;
    S.gen = (S.gen + 1) | 0;
    J.gen = S.gen;
    J.drift0 = S.drift;
    return J;
}
// ---- stage 1: background (no clouds, no fog, glow buffer kept, ground vegetation only), rainbow layer
function stage1(J) {
    var mods = J.mods, R = mods.Renderer, Ev = mods.Events, Veg = mods.Vegetation, P = J.P, W = J.W, H = J.H, wx = J.wx;
    var vegOn = !!Veg && P.vegetation !== null && P.vegetation !== false;
    var env = null, lat = J.lateral;
    var Q = {};
    for (var k in P) if (Object.prototype.hasOwnProperty.call(P, k)) Q[k] = P[k];
    if (P.season) Q.season = { spring: P.season.spring, summer: P.season.summer, autumn: P.season.autumn, winter: P.season.winter };
    Q.weather = wx; Q.clouds = false; Q.fog = false; Q.wantGlow = true; Q.debug = undefined;
    Q.vegetation = vegOn ? function (buf, w, h, e) {
        env = { season: e.season, light: e.light, snow: e.snow, wind: e.wind, seed: e.seed, lateral: lat };
        Veg.paintGround(buf, w, h, env);
    } : null;
    var bg = new Uint8ClampedArray(W * H * 4);
    var info = R.render(J.A, Q, W, H, bg);
    var season = Q.season;                          // sanitized by render()
    var dark = num(info.dark, 1);
    var light = env ? env.light : [info.light[0] * dark, info.light[1] * dark, info.light[2] * dark];
    if (vegOn && !env) env = { season: season, light: light, snow: wx.snowGround, wind: wx.wind, seed: J.seed, lateral: lat };
    // rainbow (Events decides from the sky window; only skipped when no pixel can land on screen)
    var rb = Ev.rainbow({ wx: wx, sunAlt: Q.sunAlt });
    // the bow is its own layer IN FRONT of the clouds (the rain is between us and the clouds; at level 4 the many grey
    // cumulus hid it): drawRainbow blends linearly, so painting it over black and over white gives the exact overlay
    // (alpha = 1 − (white − black) / 255, colour = black / alpha)
    var rainbowInfo = { strength: rb.strength, px: 0 }, bowBuf = null;
    if (rb.strength > 0) {
        var vis = Ev.rainbowVisibility(J.L, Q.sunAlt, Q.sunAz, J.facingSouth);
        if (vis.px + vis.px2 > 0) {
            var hYb = J.L.horizonY, nB = W * hYb * 4, bk = new Float32Array(nB), wh = new Float32Array(nB), q;
            for (q = 3; q < nB; q += 4) { bk[q] = 255; wh[q] = 255; }
            for (q = 0; q < nB; q += 4) { wh[q] = 255; wh[q + 1] = 255; wh[q + 2] = 255; }
            rainbowInfo.px = Ev.drawRainbow(bk, J.L, Q.sunAlt, Q.sunAz, J.facingSouth, rb.strength);
            Ev.drawRainbow(wh, J.L, Q.sunAlt, Q.sunAz, J.facingSouth, rb.strength);
            bowBuf = new Uint8ClampedArray(nB);
            for (q = 0; q < nB; q += 4) {
                var al = 1 - ((wh[q] - bk[q]) + (wh[q + 1] - bk[q + 1]) + (wh[q + 2] - bk[q + 2])) / 765;
                if (al < 0.004) continue;
                bowBuf[q] = bk[q] / al; bowBuf[q + 1] = bk[q + 1] / al; bowBuf[q + 2] = bk[q + 2] / al; bowBuf[q + 3] = al * 255;
            }
        }
    }
    J.bow = bowBuf;
    J.Q = Q; J.vegOn = vegOn; J.env = env; J.bg = bg; J.info = info; J.season = season; J.light = light; J.rainbow = rainbowInfo;
}
// ---- stage 2: fog layer, cloud preparation (identities, palettes: no raster)
function stage2(J) {
    var mods = J.mods, R = mods.Renderer, S = J.S, W = J.W, H = J.H, wx = J.wx, info = J.info;
    var fogBuf = new Uint8ClampedArray(W * H * 4);
    var gl = 0, gn = 0, hY = J.L.horizonY;                  // ground mean luminance (night fog colour cap)
    if (wx.fog > 0.01) for (var gy = hY; gy < H; gy += 2) for (var gx = 1, go = (gy * W + 1) * 4; gx < W; gx += 4, go += 16) {
        gl += 0.3 * J.bg[go] + 0.55 * J.bg[go + 1] + 0.15 * J.bg[go + 2]; gn++;
    }
    var fogInfo = R.renderFog(J.A, { weather: wx, fogPhase: Math.floor(J.drift0) * FOG_PER_DRIFT, seed: J.seed, sunAlt: J.Q.sunAlt,
        groundLum: gn ? gl / gn : NaN }, W, H, info, fogBuf);
    if (!fogInfo.active) fogBuf = null;
    J.fog = fogBuf; J.fogInfo = fogInfo;
    J.clouds = mods.Clouds ? mods.Clouds.prepare({ W: W, H: H, L: J.L, wx: wx, base: info.cloudBase, skyCol: info.skyCol,
        light: info.light, glow: info.glow, driftPx: Math.floor(J.drift0), sun: { x: info.sun.x, y: info.sun.y, alt: J.Q.sunAlt },
        seed: J.seed, lateral: J.lateral, facingSouth: J.facingSouth, palPrev: S.palKey }) : null;
    if (J.clouds) S.palKey = J.clouds.palKey;      // palette hysteresis (a slow palette drift does not re-key every sprite)
}
// ---- stage 3: nimbostratus deck (levels 4–5 only): its noise field is built once per size, one band of rows per
// call (≈ 1 s in V4 in one go: never in one slice), then the raster. Returns true when done.
function stage3(J) {
    var C = J.mods.Clouds;
    if (J.clouds && C.deckFieldStep && !C.deckFieldStep(J.clouds)) return false;
    J.deck = J.clouds ? C.deck(J.clouds) : null;
    return true;
}
// ---- stage 4: trees, aurora, meteors, particles; publish M
function stage4(J) {
    var mods = J.mods, Ev = mods.Events, Veg = mods.Vegetation, S = J.S, P = J.P, Q = J.Q, W = J.W, H = J.H, wx = J.wx;
    var env = J.env, trees = [];
    if (J.vegOn && env) {
        // while the snow on the ground ramps, quantize it for the tree sprites (1/10) so the 3 tree rasters do not
        // change every minute; the exact value is used again once it settles
        var envT = env, snow = num(env.snow, 0);
        if (S.lastSnow !== null && Math.abs(snow - S.lastSnow) > 1e-6) {
            envT = {}; for (var ek in env) if (Object.prototype.hasOwnProperty.call(env, ek)) envT[ek] = env[ek];
            envT.snow = Math.round(snow * 10) / 10;
        }
        S.lastSnow = snow;
        trees = Veg.treeSprites(W, H, envT);
    }
    var flowers = [];
    if (J.vegOn) {
        try { var lay = Veg.layout(J.seed, W, H); for (var f = 0; f < lay.flowers.length; f++) flowers.push({ x: lay.flowers[f].x, y: lay.flowers[f].y }); }
        catch (e) { flowers = []; }
    }
    // aurora, meteors (Kp from P.kp; no cloud gate for showers: meteors are hidden by z-order)
    var lat = num(P.lat, J.facingSouth ? 46 : -46), lon = num(P.lon, 0);
    var aur = Ev.aurora({ date: J.dateMs, lat: lat, lon: lon, kp: (typeof P.kp === 'number' && isFinite(P.kp)) ? P.kp : null,
        sunAlt: Q.sunAlt, moonAlt: num(Q.moonAlt, -90), moonFraction: num(Q.moonFraction, 0), wx: wx, fog: wx.fog, seed: J.seed,
        force: !!P.forceAurora });
    var aurSprites = Ev.auroraSprites(aur, W, H, J.L);
    var mc = Ev.meteorContext(J.dateMs, lat, lon, { sunAlt: Q.sunAlt, moonAlt: num(Q.moonAlt, -90), moonFraction: num(Q.moonFraction, 0),
        wx: wx, summer: J.season.summer, seed: J.seed, force: !!P.forceMeteors });
    var crowns = [];
    for (var t = 0; t < trees.length; t++) crowns.push(trees[t].crown);
    var pc = mods.Particles ? mods.Particles.particleContext({ W: W, H: H, L: J.L, wx: wx, season: J.season, light: J.light,
        windScreen: J.ws, trees: crowns, temp: wx.temp, sunAlt: Q.sunAlt, seed: J.seed, flowers: flowers,
        facingSouth: J.facingSouth }) : null;

    var C = J.clouds, lv = C ? C.lv : null;
    var anyCloud = !!(C && ((lv.ciN > 0 && lv.ciA > 0) || (lv.cuN > 0 && lv.cuA > 0) || lv.deck > 0 || C.cbOn));
    var deckW = J.deck ? J.deck.w : 0;
    J.M = {
        mods: mods, A: J.A, W: W, H: H, L: J.L, wx: wx, facingSouth: J.facingSouth, seed: J.seed, dateMs: J.dateMs,
        t0: J.nowMs, drift0: J.drift0, rate: J.rate, lateral: J.lateral, windScreen: J.ws, gen: J.gen,
        bg: J.bg, info: J.info, light: J.light, env: env, rainbow: J.rainbow, bow: J.bow,
        fog: J.fog, fogInfo: J.fogInfo,
        clouds: C, deck: J.deck, deckW: deckW, trees: trees,
        aurora: aur, auroraSprites: aurSprites, meteors: mc, particles: pc,
        animated: {
            clouds: anyCloud && Math.abs(J.rate) > 0,
            trees: trees.length > 0 && wx.wind > 0,
            particles: pc ? mods.Particles.activeLevel(pc) : 0,
            meteors: mc.total > 0,
            aurora: aurSprites.length > 0
        }
    };
}
function stepMinute(J) {
    if (J.M) return true;
    if (J.stage === 3 && !J.deckDone) { J.deckDone = stage3(J); return false; }   // stage 3 repeats until the deck is ready
    J.stage++;
    if (J.stage === 1) stage1(J);
    else if (J.stage === 2) stage2(J);
    else if (J.stage === 3) J.deckDone = stage3(J);
    else { stage4(J); return true; }
    return false;
}
function minute(mods, A, S, P, W, H, nowMs) {
    var J = beginMinute(mods, A, S, P, W, H, nowMs);
    while (!stepMinute(J)) { /* stages back to back */ }
    return J.M;
}

// ------------------------------------------------------------------ per tick
function cloudList(M, D) { return M.clouds ? M.mods.Clouds.list(M.clouds, D) : []; }
function deckState(M, D) {
    if (!M.deck) return null;
    return { x: M.mods.Clouds.deckX(M.clouds, D), w: M.deck.w, h: M.deck.h, key: M.deck.key, opacity: M.deck.opacity, z: M.mods.Clouds.Z.d };
}
function frameState(M, S, nowMs) {
    var D = pixDrift(M, nowMs);
    var Lt = frameLight(M, nowMs);
    return { t: nowMs / 1000, drift: D, rate: M.rate, clouds: cloudList(M, D), deck: deckState(M, D),
             trees: Lt.trees, aurora: Lt.aurora, meteors: Lt.meteors, particles: Lt.particles };
}

// Lightning start segments {x0, x1, y} under the cumulonimbi on screen at whole-pixel drift D. A base lower than
// BOLT_MIN px above the horizon (the bolt would be a short stub hidden in the tree band) starts the bolt inside the
// cloud's dark lower part instead. The start column avoids the tree crowns (the bolt is under the trees: z 6.5).
function boltBases(M, D) {
    if (!M.clouds || !M.clouds.cbOn) return [];
    var bases = M.mods.Clouds.stormBases(M.clouds, D), hYb = M.L.horizonY, cb = [], i, sg;
    for (i = 0; i < bases.length; i++) {
        var b = bases[i], y = Math.min(b.y, hYb - BOLT_MIN);
        var segs = [[Math.max(b.x0, b.x - 0.25 * (b.x1 - b.x0)), Math.min(b.x1, b.x + 0.25 * (b.x1 - b.x0))]];
        for (var tc = 0; tc < M.trees.length; tc++) {
            var cr = M.trees[tc].crown;
            if (!cr || cr.y > hYb || cr.y + cr.h < (y + hYb) / 2) continue;   // crown beside the bolt's lower half
            var c0 = cr.x - 2, c1 = cr.x + cr.w + 2, nsg = [];
            for (sg = 0; sg < segs.length; sg++) {
                if (segs[sg][1] < c0 || segs[sg][0] > c1) { nsg.push(segs[sg]); continue; }
                if (segs[sg][0] < c0 - 1) nsg.push([segs[sg][0], c0 - 1]);
                if (segs[sg][1] > c1 + 1) nsg.push([c1 + 1, segs[sg][1]]);
            }
            segs = nsg;
        }
        for (sg = 0; sg < segs.length; sg++) if (segs[sg][1] - segs[sg][0] >= 1 && segs[sg][1] >= 0 && segs[sg][0] < M.W)
            cb.push({ x0: Math.max(0, segs[sg][0]), x1: Math.min(M.W - 1, segs[sg][1]), y: y });
    }
    return cb;
}

// The instant (ms, ≥ t0) at which a frame that stays on screen for a whole minute (animations off) is composed: the
// first one in 0.4 s steps that is not inside a lightning flash (a flash or a bolt must not freeze for a minute).
function staticInstant(M, t0) {
    var tc = t0;
    if (!M.particles) return tc;
    for (var g = 0; g < 8; g++) {
        var L = frameLight(M, tc);
        if (!(L.particles && L.particles.flash > 0)) break;
        tc += 400;
    }
    return tc;
}

// The cheap per-tick part (trees, aurora, meteors, particles) at nowMs. Pure: no change to S.
function frameLight(M, nowMs) {
    var mods = M.mods, t = nowMs / 1000, dtM = Math.max(0, (nowMs - M.t0) / 1000), wx = M.wx, i;
    var R = { t: t, trees: [], aurora: [], meteors: [], particles: null };
    for (i = 0; i < M.trees.length; i++)
        R.trees.push(mods.Vegetation.swayFrame(M.trees[i], t, wx.wind, M.lateral, wx.gust, wx.temp, i));
    for (i = 0; i < M.auroraSprites.length; i++) {
        var a = M.auroraSprites[i], sh = a.shimmer || { period: 5, amp: 0, phase: 0 };
        var op2 = 1 - sh.amp * (0.5 + 0.5 * Math.sin(2 * Math.PI * (t / sh.period + sh.phase)));
        R.aurora.push({ id: a.id, x: Math.round(a.x + a.drift * dtM), y: a.y, opacity: op2 });
    }
    if (M.animated.meteors) R.meteors = mods.Events.meteorRects(M.meteors, M.L, M.facingSouth, t);
    if (M.particles) R.particles = mods.Particles.particleRects(M.particles, t,
        { cb: M.particles.stormOn ? boltBases(M, pixDrift(M, nowMs)) : [] });
    return R;
}

function cloudSprite(M, id, key) { return M.mods.Clouds.sprite(M.clouds, id, key); }
// raster cache for composite(): S.sprites[id] = {key, sp}
function cacheSprite(M, S, id, key) {
    var e = S.sprites[id];
    if (!e || e.key !== key) e = S.sprites[id] = { key: key, sp: cloudSprite(M, id, key) };
    return e.sp;
}
function pruneSprites(S, list) {
    var keep = {};
    for (var i = 0; i < list.length; i++) keep[list[i].id] = 1;
    for (var id in S.sprites) if (!keep[id]) delete S.sprites[id];
}

// ------------------------------------------------------------------ full composite (node / animations off)
function blendRect(out, W, H, yMax, r) {
    var a = r.a;
    if (!(a > 0)) return;
    if (a > 1) a = 1;
    var x0 = Math.max(0, r.x | 0), y0 = Math.max(0, r.y | 0), x1 = Math.min(W, (r.x + r.w) | 0), y1 = Math.min(yMax, (r.y + r.h) | 0);
    var k = 1 - a, cr = r.r * a, cg = r.g * a, cb = r.b * a;
    for (var y = y0; y < y1; y++) for (var x = x0, o = (y * W + x0) * 4; x < x1; x++, o += 4) {
        out[o] = out[o] * k + cr; out[o + 1] = out[o + 1] * k + cg; out[o + 2] = out[o + 2] * k + cb;
    }
}
function blendSprite(out, W, yMax, buf, sx, sy, sw, sh, opacity) {
    for (var y = 0; y < sh; y++) {
        var Y = sy + y;
        if (Y < 0 || Y >= yMax) continue;
        for (var x = 0; x < sw; x++) {
            var X = sx + x;
            if (X < 0 || X >= W) continue;
            var s = (y * sw + x) * 4, al = buf[s + 3];
            if (!al) continue;
            var o = (Y * W + X) * 4, a = al / 255 * opacity;
            if (a >= 1) { out[o] = buf[s]; out[o + 1] = buf[s + 1]; out[o + 2] = buf[s + 2]; continue; }
            out[o] += (buf[s] - out[o]) * a; out[o + 1] += (buf[s + 1] - out[o + 1]) * a; out[o + 2] += (buf[s + 2] - out[o + 2]) * a;
        }
    }
}

// opts.layers: optional {aurora, meteors, clouds, trees, fog, particles: bool} to switch layers off (tests)
function composite(M, S, nowMs, out, opts) {
    var W = M.W, H = M.H, hY = M.L.horizonY, i;
    var on = function (name) { return !(opts && opts.layers && opts.layers[name] === false); };
    var F = frameState(M, S, nowMs);
    out.set(M.bg);
    if (on('aurora')) for (i = 0; i < M.auroraSprites.length; i++) {
        var a = M.auroraSprites[i];
        blendSprite(out, W, hY, a.buf, F.aurora[i].x, a.y, a.w, a.h, F.aurora[i].opacity);
    }
    if (on('meteors')) for (i = 0; i < F.meteors.length; i++) blendRect(out, W, H, hY, F.meteors[i]);
    if (on('clouds')) {
        var dk = F.deck, deckDone = !dk;
        for (i = 0; i <= F.clouds.length; i++) {
            var c = F.clouds[i];
            if (!deckDone && (!c || c.z >= dk.z)) {
                blendSprite(out, W, hY, M.deck.buf, dk.x, 0, dk.w, dk.h, dk.opacity);
                blendSprite(out, W, hY, M.deck.buf, dk.x + dk.w, 0, dk.w, dk.h, dk.opacity);
                deckDone = true;
            }
            if (!c) break;
            var sp = cacheSprite(M, S, c.id, c.key);
            blendSprite(out, W, hY, sp.buf, c.x, c.y, sp.w, sp.h, c.opacity);
        }
        pruneSprites(S, F.clouds);
    }
    if (on('rainbow') && M.bow) blendSprite(out, W, hY, M.bow, 0, 0, W, hY, 1);   // z 5: in front of the clouds
    if (on('particles') && F.particles && F.particles.bolt)               // z 6.5: under the trees and the fog
        for (i = 0; i < F.particles.bolt.length; i++) blendRect(out, W, H, hY, F.particles.bolt[i]);
    if (on('trees')) for (i = 0; i < M.trees.length; i++) {
        var tr = M.trees[i], fi = F.trees[i];
        blendSprite(out, W, H, tr.frames[clamp(fi | 0, 0, tr.frames.length - 1)], tr.x, tr.y, tr.w, tr.h, 1);
    }
    if (on('fog') && M.fog) blendSprite(out, W, H, M.fog, 0, 0, W, H, 1);
    if (on('particles') && F.particles) {
        var P = F.particles;
        for (i = 0; i < P.rects.length; i++) blendRect(out, W, H, H, P.rects[i]);
        if (P.flash > 0) blendRect(out, W, H, H, { x: 0, y: 0, w: W, h: H, r: 255, g: 255, b: 255, a: P.flash });
    }
    for (i = 3; i < out.length; i += 4) out[i] = 255;
    return F;
}

.pragma library
// BitDay scene compositor: pure JavaScript, one frame per call, no global state.
// prepareAssets() turns the decoded layer images into typed arrays once;
// render() composes a W×H RGBA frame for a given sun/moon/weather/season state.

var NW = 480, NH = 270, HZ = 212, BAND = 58;          // native plate geometry
var NOON = 4; var GOFF = 32;                           // glow encoding offset (DATA.glowOffset)
                                          // keyframe index of 05-Mid-Afternoon
var KEY_AM = [10, 11, 0, 1, 2, 3, 4];                   // 11 Mid-Night .. 05 noon (rising sun)
var KEY_PM = [10, 9, 8, 7, 6, 5, 4];                    // 11 Mid-Night .. 05 noon (setting sun, reversed)

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function lerp(a, b, t) { return a + (b - a) * t; }
function smoothstep(e0, e1, x) { var t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }
function hash(x, y, s) {                                // deterministic 0..1
    var h = (x * 374761393 + y * 668265263 + s * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = h ^ (h >>> 16);
    return (h >>> 0) / 4294967296;
}

// ------------------------------------------------------------------ assets
// img.* = {w, h, c, data} raw interleaved channels (contents/code/assets.js), or {w, h, data} RGBA
// (decoded PNG in the node tools). Raw layers are used without copies.
function rawLayer(im, c) {
    if (im.c === c) return im.data;
    var n = im.w * im.h, out = new Uint8Array(n * c), sc = im.c || 4;
    for (var i = 0; i < n; i++) for (var k = 0; k < c; k++) out[i * c + k] = im.data[i * sc + (c === 2 && k === 1 ? 3 : k)];
    return out;
}
// The paintings dither their sky gradients with 1-px checkers, which read as square blocks once upscaled: the sky
// rows of every plate are smoothed once here (5×5 box, separable, within the sky). opts.rawSky keeps the paintings'
// pixels (round-trip check against the originals).
function smoothSky(pl) {
    var rows = HZ, tmp = new Float32Array(NW * rows * 3), x, y, c, d, s, n;
    for (y = 0; y < rows; y++) for (x = 0; x < NW; x++) for (c = 0; c < 3; c++) {
        s = 0; n = 0;
        for (d = -2; d <= 2; d++) { var xx = x + d; if (xx >= 0 && xx < NW) { s += pl[(y * NW + xx) * 3 + c]; n++; } }
        tmp[(y * NW + x) * 3 + c] = s / n;
    }
    for (y = 0; y < rows; y++) for (x = 0; x < NW; x++) for (c = 0; c < 3; c++) {
        s = 0; n = 0;
        for (d = -2; d <= 2; d++) { var yy = y + d; if (yy >= 0 && yy < rows) { s += tmp[(yy * NW + x) * 3 + c]; n++; } }
        pl[(y * NW + x) * 3 + c] = Math.round(s / n);
    }
}
function prepareAssets(DATA, img, opts) {
    var K = DATA.keyframes.length, i, k, x, y;
    var platesRaw = rawLayer(img.plates, 3), plates = [];
    for (k = 0; k < K; k++) plates.push(platesRaw.subarray(k * NW * NH * 3, (k + 1) * NW * NH * 3));
    if (!(opts && opts.rawSky)) {
        plates = plates.map(function (pl) { var c = new Uint8Array(pl.length); c.set(pl); smoothSky(c); return c; });
    }
    var R2 = DATA.glowR * 2;
    var skyRaw = rawLayer(img.glowSky, 3), gndRaw = rawLayer(img.glowGnd, 3);
    var gsky = [], ggnd = [];
    for (k = 0; k < K; k++) {
        gsky.push(skyRaw.subarray(k * R2 * R2 * 3, (k + 1) * R2 * R2 * 3));
        ggnd.push(gndRaw.subarray(k * R2 * BAND * 3, (k + 1) * R2 * BAND * 3));
    }
    var cloudsRaw = rawLayer(img.clouds, 2), cloudW = img.clouds.w;
    var sprites = [];
    for (i = 0; i < DATA.sprites.length; i++) {
        var sp = DATA.sprites[i], lv = new Uint8Array(sp.w * sp.h), n = 0;
        for (y = 0; y < sp.h; y++) for (x = 0; x < sp.w; x++) {
            var ci = ((sp.ay + y) * cloudW + sp.ax + x) * 2;
            var v = cloudsRaw[ci + 1] > 127 ? Math.round(cloudsRaw[ci] / 80) : 0;
            lv[y * sp.w + x] = v; if (v) n++;
        }
        sprites.push({ w: sp.w, h: sp.h, lv: lv, px: n, frame: sp.frame, x: sp.x, y: sp.y });
    }
    var terrain = rawLayer(img.terrain, 1);
    var ground = [];                                       // ground brightness per keyframe (rows 245..269)
    for (k = 0; k < K; k++) {
        var acc = [0, 0, 0], cnt = 0;
        for (y = 245; y < NH; y++) for (x = 0; x < NW; x++) {
            var q = (y * NW + x) * 3;
            acc[0] += plates[k][q]; acc[1] += plates[k][q + 1]; acc[2] += plates[k][q + 2]; cnt++;
        }
        ground.push([acc[0] / cnt, acc[1] / cnt, acc[2] / cnt]);
    }
    var kf = DATA.keyframes.map(function (f, idx) {
        return { name: f.name, moon: f.light.type === 'moon', light: f.light, glowOrigin: f.glowOrigin,
                 disc: f.disc, star: f.star, clouds: f.clouds, index: idx };
    });
    for (k = 0; k < K; k++) if (!kf[k].disc) kf[k].disc = kf[(k + 1) % K].disc || [255, 240, 220];
    return { DATA: DATA, K: K, plates: plates, gsky: gsky, ggnd: ggnd, sprites: sprites, terrain: terrain,
             ground: ground, kf: kf, R: DATA.glowR, goff: DATA.glowOffset };
}

// Prepared assets are immutable and identical for every wallpaper instance: build them once per
// plasmashell process and share them (decodeFn is only called the first time).
var _shared = null;
function sharedAssets(DATA, decodeFn) {
    if (!_shared) _shared = prepareAssets(DATA, decodeFn());
    return _shared;
}

// ------------------------------------------------------------------ time of day -> keyframe blend
// The paintings are keyed to the sun altitude (measured on them, then widened so dawn/dusk last
// ~25 min like real twilight): 01 -5°, 02 -0.6°, 03 0.458·max,
// 04 0.796·max, 05 max (noon), 06 0.796·max, 07 0.477·max (03 capped at 14°, 07 at 11°: golden hour), 08 -0.9°, 09 -4.5°, 10/12 early/late night,
// 11 the lowest sun of the night. Morning and evening use their own paintings.
function keyBlend(sunAlt, maxAlt, minAlt, morning) {
    var list = morning ? KEY_AM : KEY_PM;
    var a11 = Math.max(-18, minAlt);
    var aNight = Math.max(-10, a11 + 0.5 * (-5 - a11));
    var M = Math.max(maxAlt, 1.5);
    var alts = morning
        ? [a11, aNight, -5.0, -0.6, clamp(0.458 * M, 1, 14), Math.max(0.796 * M, 1.2), M]
        : [a11, aNight, -4.5, -0.9, clamp(0.477 * M, 1, 11), Math.max(0.796 * M, 1.2), M];
    for (var i = 1; i < alts.length; i++) if (alts[i] < alts[i - 1]) alts[i] = alts[i - 1];
    if (!(sunAlt > alts[0])) {                         // at/below the bottom: last key of a collapsed run
        var j0 = 0;
        while (j0 + 1 < alts.length && alts[j0 + 1] <= alts[0] + 1e-9) j0++;
        return { a: list[j0], b: list[j0], t: 0 };
    }
    for (i = 0; i < alts.length - 1; i++) {
        if (sunAlt <= alts[i + 1]) {
            var span = alts[i + 1] - alts[i];
            if (span <= 1e-6) continue;
            return { a: list[i], b: list[i + 1], t: (sunAlt - alts[i]) / span };
        }
    }
    return { a: list[list.length - 1], b: list[list.length - 1], t: 0 };
}

// Weighted keyframes for the current instant. Morning and evening use different paintings; around
// solar midnight both branches are cross-faded (±30° of hour angle) so that white nights and polar
// summers stay continuous (both branches only meet in 11 Mid-Night when the sun goes below -18°).
function keyWeights(P) {
    if (!isFinite(P.hourAngle)) P.hourAngle = undefined;
    var am = keyBlend(P.sunAlt, P.maxAlt, P.minAlt, true), pm = keyBlend(P.sunAlt, P.maxAlt, P.minAlt, false);
    var mAM;
    if (P.hourAngle === undefined || P.hourAngle === null) mAM = P.morning ? 1 : 0;
    else {
        var ha = P.hourAngle;                               // -180..180, negative before solar noon
        var fromMidnight = ha < 0 ? ha + 180 : ha - 180;    // >0 just after midnight (morning), <0 before
        mAM = clamp(0.5 + fromMidnight / 60, 0, 1);
        if (Math.abs(ha) < 90) mAM = clamp(0.5 - ha / 30, 0, 1);   // around noon: ±15° cross-fade
    }
    var acc = {};
    function add(k, w) { if (w > 1e-6) acc[k] = (acc[k] || 0) + w; }
    add(am.a, mAM * (1 - am.t)); add(am.b, mAM * am.t);
    add(pm.a, (1 - mAM) * (1 - pm.t)); add(pm.b, (1 - mAM) * pm.t);
    var res = [];
    for (var k in acc) res.push({ k: parseInt(k, 10), w: acc[k] });
    res.sort(function (x, y) { return y.w - x.w; });
    return res;
}
function wsum(KW, get) {                                // weighted sum of 3-vectors from keyframes
    var r = [0, 0, 0], tw = 0;
    for (var i = 0; i < KW.length; i++) {
        var v = get(KW[i].k);
        if (!v) continue;
        r[0] += v[0] * KW[i].w; r[1] += v[1] * KW[i].w; r[2] += v[2] * KW[i].w; tw += KW[i].w;
    }
    return tw > 0 ? [r[0] / tw, r[1] / tw, r[2] / tw] : null;
}

// ------------------------------------------------------------------ geometry helpers
function layout(W, H) {
    var horizonY = H - BAND;
    return { W: W, H: H, horizonY: horizonY, skyH: horizonY, yScale: Math.max(40, horizonY - 20), xScale: W * 0.0036 };
}
// screen position of a body from altitude/azimuth (deg). The viewer faces the equator:
// facing south (northern hemisphere) east is on the left, facing north it is on the right.
function bodyXY(L, alt, az, facingSouth) {
    var d = facingSouth ? az - 180 : az;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return { x: L.W / 2 + d * L.xScale, y: L.horizonY - L.yScale * Math.sin(alt * Math.PI / 180) };
}
function srcCol(L, x) {
    if (L.W <= NW) return x + ((NW - L.W) >> 1);
    var s = (x - ((L.W - NW) >> 1)) % NW;
    return s < 0 ? s + NW : s;
}

// ------------------------------------------------------------------ main compositor
// P = { sunAlt, sunAz, maxAlt, minAlt, morning, moonAlt, moonAz, moonFraction,
//       moonLimbAngle (deg on screen, 0 = bright limb up, 90 = right), facingSouth,
//       weather (vector of weather.js: sky 0..4, precip, snowFrac, hailFrac, fog, storm, wind, snowGround),
//       season{spring,summer,autumn,winter}, seed, vegetation: fn(buf,W,H,env) | null, wantGlow,
//       debug: {key, sun:{x,y}, clouds:'keyframe', noTint:true} (round-trip check of the layers only) }
// The clouds, the fog layer and the rainbow are drawn by clouds.js / renderFog / events.js (scene.js).
function sanitize(P) {
    function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
    P.sunAlt = num(P.sunAlt, 0); P.sunAz = num(P.sunAz, 180);
    P.maxAlt = num(P.maxAlt, 50); P.minAlt = num(P.minAlt, -40);
    P.moonFraction = clamp(num(P.moonFraction, 0.5), 0, 1); P.moonLimbAngle = num(P.moonLimbAngle, 90);
    if (P.moonAlt !== undefined) { P.moonAlt = num(P.moonAlt, -90); P.moonAz = num(P.moonAz, 180); }
    var s = P.season || {}, sp = Math.max(0, num(s.spring, 0)), su = Math.max(0, num(s.summer, 0)),
        au = Math.max(0, num(s.autumn, 0)), wi = Math.max(0, num(s.winter, 0)), tot = sp + su + au + wi;
    P.season = tot > 0 ? { spring: sp / tot, summer: su / tot, autumn: au / tot, winter: wi / tot }
                       : { spring: 0, summer: 1, autumn: 0, winter: 0 };
    P.facingSouth = P.facingSouth !== false;
    return P;
}

function render(A, P, W, H, out) {
    P = sanitize(P);
    W = Math.max(1, W | 0); H = Math.max(1, H | 0);
    var L = layout(W, H);
    var wx = P.weather || {};
    var fog = clamp(wx.fog || 0, 0, 1), storm = clamp(wx.storm || 0, 0, 1);
    var snowGround = clamp(wx.snowGround || 0, 0, 1), wind = clamp(wx.wind === undefined ? 0.15 : wx.wind, 0, 1);
    var sky = clamp(typeof wx.sky === 'number' && isFinite(wx.sky) ? wx.sky : 0, 0, 4);
    var ov = smoothstep(3, 4, sky);                      // nimbostratus deck (level 4 → 5)
    var gcu = smoothstep(2, 3, sky);                     // white → grey cumulus (level 3 → 4)
    var hide = smoothstep(3, 3.9, sky);                  // the deck hides sun, moon and stars
    var precip = clamp(wx.precip || 0, 0, 1);
    var rain = precip * clamp(1 - (wx.snowFrac || 0) - (wx.hailFrac || 0), 0, 1);
    var season = P.season || { spring: 0, summer: 1, autumn: 0, winter: 0 };
    var KW = (P.debug && P.debug.key !== undefined) ? [{ k: P.debug.key, w: 1 }] : keyWeights(P);
    var KA = A.kf[KW[0].k], KB = A.kf[(KW[1] || KW[0]).k], nK = KW.length;
    var KP = KW.map(function (e) { return A.plates[e.k]; }), KWW = KW.map(function (e) { return e.w; });
    var gN = A.ground[NOON], gM = wsum(KW, function (k) { return A.ground[k]; });
    var light = [gM[0] / gN[0], gM[1] / gN[1], gM[2] / gN[2]];
    // sky colour from the level: blue (1–3) → blue tending to grey (4) → grey (5); darkness derived from the deck,
    // the precipitation and the storm (a rainy / stormy overcast is darker than a dry one)
    var wet = clamp(storm + precip, 0, 1);
    var grey = clamp(0.88 * ov + 0.5 * gcu * (1 - ov) + 0.15 * storm + 0.2 * precip, 0, 0.95);
    var dark = 1 - ov * (0.16 + 0.16 * wet) - 0.12 * gcu * (1 - ov) - 0.22 * storm - 0.1 * precip;
    // cumulonimbi (storm) hide the sun and the stars even where their sprites leave gaps
    var cbHide = storm * smoothstep(2.4, 3, sky);
    var noTint = !!(P.debug && P.debug.noTint);
    var x, y, o, i, c, sx;
    var hY = L.horizonY;

    // ---- 1. background: sky rows stretched (tall screens) or cropped, terrain band 1:1, keyframe blend
    var keep = 100;                                  // bottom sky rows copied 1:1 (dither bands)
    var colq = new Int32Array(W);
    for (x = 0; x < W; x++) colq[x] = srcCol(L, x) * 3;
    var p0 = KP[0], p1 = nK > 1 ? KP[1] : KP[0], w0 = KWW[0], w1 = nK > 1 ? KWW[1] : 0;
    var tintSky = grey > 0 || dark < 1, darkG = 0.15 + 0.85 * dark;
    for (y = 0; y < H; y++) {
        var r0, r1, fy = 0;
        if (y >= hY) { r0 = r1 = HZ + (y - hY); }
        else if (hY <= HZ) { r0 = r1 = y + (HZ - hY); }
        else if (y >= hY - keep) { r0 = r1 = y - (hY - HZ); }
        else {
            var f = y / (hY - keep) * (HZ - keep);
            r0 = Math.floor(f); r1 = Math.min(r0 + 1, HZ - keep); fy = f - r0;
        }
        var b0 = r0 * NW * 3, b1 = r1 * NW * 3, isSky = y < hY, fy1 = 1 - fy;
        o = y * W * 4;
        for (x = 0; x < W; x++, o += 4) {
            var q0 = b0 + colq[x], q1 = b1 + colq[x], R, G, B;
            if (nK <= 2) {
                if (fy) {
                    R = (p0[q0] * fy1 + p0[q1] * fy) * w0 + (p1[q0] * fy1 + p1[q1] * fy) * w1;
                    G = (p0[q0 + 1] * fy1 + p0[q1 + 1] * fy) * w0 + (p1[q0 + 1] * fy1 + p1[q1 + 1] * fy) * w1;
                    B = (p0[q0 + 2] * fy1 + p0[q1 + 2] * fy) * w0 + (p1[q0 + 2] * fy1 + p1[q1 + 2] * fy) * w1;
                } else {
                    R = p0[q0] * w0 + p1[q0] * w1; G = p0[q0 + 1] * w0 + p1[q0 + 1] * w1; B = p0[q0 + 2] * w0 + p1[q0 + 2] * w1;
                }
            } else {
                R = G = B = 0;
                for (var j = 0; j < nK; j++) {
                    var pk = KP[j], wk = KWW[j];
                    R += (pk[q0] * fy1 + pk[q1] * fy) * wk; G += (pk[q0 + 1] * fy1 + pk[q1 + 1] * fy) * wk; B += (pk[q0 + 2] * fy1 + pk[q1 + 2] * fy) * wk;
                }
            }
            out[o + 3] = 255;
            if (isSky) {
                if (tintSky) {
                    var gv = (0.3 * R + 0.55 * G + 0.15 * B) * 0.92;
                    R = (R + (gv * 0.97 - R) * grey) * dark; G = (G + (gv - G) * grey) * dark; B = (B + (gv * 1.08 - B) * grey) * dark;
                }
                out[o] = R; out[o + 1] = G; out[o + 2] = B;
            } else {
                out[o] = R; out[o + 1] = G; out[o + 2] = B;
                var cls = A.terrain[(y - hY) * NW + colq[x] / 3];
                if (cls >= 2 && !noTint) seasonTint(out, o, season);
                if (snowGround > 0 && cls >= 1 && (y - hY) > 14) {   // snow settles on the grass, patchy first
                    var th = snowGround * 1.25 - hash(x, y, 7) * 0.35 - (cls === 1 ? 0 : 0.05);
                    if (th > 0) {
                        var sw = clamp(th * 2.2, 0, 0.9);
                        var tex = 0.86 + 0.14 * clamp((0.3 * out[o] + 0.55 * out[o + 1] + 0.15 * out[o + 2]) / (180 * Math.max(0.2, light[1])), 0, 1.2);
                        out[o] = lerp(out[o], 236 * light[0] * tex, sw); out[o + 1] = lerp(out[o + 1], 242 * light[1] * tex, sw);
                        out[o + 2] = lerp(out[o + 2], 250 * Math.min(light[2] * 1.1, 1.2) * tex, sw);
                    }
                }
                if (tintSky) {
                    var gl = 0.3 * out[o] + 0.55 * out[o + 1] + 0.15 * out[o + 2], gg = grey * 0.35;
                    out[o] = (out[o] + (gl - out[o]) * gg) * darkG; out[o + 1] = (out[o + 1] + (gl - out[o + 1]) * gg) * darkG;
                    out[o + 2] = (out[o + 2] + (gl - out[o + 2]) * gg) * darkG;
                }
            }
        }
    }

    // ---- 2. stars (deep night, clear sky)
    var night = clamp((-7 - P.sunAlt) / 9, 0, 1) * (1 - fog * 0.7) * (1 - 0.75 * cbHide) * (1 - hide) * (1 - 0.3 * gcu);
    if (night > 0.02) {
        var sc = wsum(KW, function (k) { return A.kf[k].star; }) || [150, 140, 190];
        var top = hY - 30, stars = starList(A, W, top);
        for (var si = 0; si < stars.length; si += 3) {
            x = stars[si]; y = stars[si + 1];
            var hsh = stars[si + 2];
            {
                var b = night * (0.45 + 0.55 * hash(x, y, 3)) * (1 - y / top * 0.6);
                o = (y * W + x) * 4;
                out[o] = lerp(out[o], Math.max(sc[0], 230), b); out[o + 1] = lerp(out[o + 1], Math.max(sc[1], 225), b);
                out[o + 2] = lerp(out[o + 2], Math.max(sc[2], 255), b);
                if (hsh > 0.99985 && x + 1 < W) {
                    o += 4; out[o] = lerp(out[o], sc[0], b * 0.6); out[o + 1] = lerp(out[o + 1], sc[1], b * 0.6); out[o + 2] = lerp(out[o + 2], sc[2], b * 0.6);
                }
            }
        }
    }

    // ---- 3. moon (phase + faint earthshine)
    var moonPos = null;
    if (P.moonAlt !== undefined && P.moonAlt > -3) {
        moonPos = bodyXY(L, P.moonAlt, P.moonAz, P.facingSouth);
        // no moon disc in a storm sky, nor behind the deck
        var vis = (1 - fog * 0.6) * (1 - cbHide) * (1 - hide);
        var dayness = clamp((P.sunAlt + 4) / 10, 0, 1);
        if (vis > 0.02) drawMoon(out, L, moonPos, 12, P.moonFraction, P.moonLimbAngle, vis * (1 - 0.55 * dayness), dayness);
    }

    // ---- 4. sun disc
    var sunPos = (P.debug && P.debug.sun) ? P.debug.sun : bodyXY(L, P.sunAlt, P.sunAz, P.facingSouth);
    var discCol = wsum(KW, function (k) { return A.kf[k].disc; });
    var sunVis = (1 - fog * 0.3) * (1 - 0.75 * cbHide) * (1 - hide);
    if (sunVis > 0.02 && sunPos.y < hY + 16) drawDisc(out, L, sunPos, 15, discCol, sunVis);

    // ---- 5. cloud colours (clouds.js palettes); the paintings' own clouds only for the round-trip check
    var cloudBase = [0, 1, 2].map(function (j) { return wsum(KW, function (k) { return A.kf[k].clouds[j]; }); });
    if (P.debug && P.debug.clouds === 'keyframe') {
        var list = keyframeClouds(A, KA, L);
        for (i = 0; i < list.length; i++) drawCloud(out, L, A.sprites[list[i].s], list[i].x, list[i].y, cloudBase, list[i].flip, list[i].fade, list[i].id);
    }

    // ---- 6. additive glows (over the clouds, like the paintings)
    var glowK = (1 - 0.85 * smoothstep(3, 3.9, sky)) * (1 - 0.4 * fog) * (1 - 0.6 * cbHide);
    // under a grey sky the glow (measured over a saturated blue sky, hence red-biased) is pulled toward its
    // brightest channel, so overcast / rain / snow skies get a neutral bright halo instead of a brown one
    var gDes = grey * 0.8;
    var glowAcc = P.wantGlow ? new Int16Array(W * H * 3) : null;   // additive glow (clouds.js tints its sprites with it)
    var skyG = [], gndG = [], nightW = 0;
    for (i = 0; i < nK; i++) {
        if (A.kf[KW[i].k].moon) { nightW += KW[i].w; continue; }
        skyG.push({ g: A.gsky[KW[i].k], w: KW[i].w * glowK }); gndG.push({ g: A.ggnd[KW[i].k], w: KW[i].w * glowK });
    }
    if (glowK > 0.01 && skyG.length) {
        addGlow(out, L, skyG, sunPos, A.R, false, glowAcc, gDes);
        addGlow(out, L, gndG, sunPos, A.R, true, glowAcc, gDes);
    }
    if (moonPos && P.moonAlt > 0) {
        var mg = nightW * glowK * clamp(P.moonFraction * 1.4, 0.15, 1);
        if (mg > 0.01) addGlow(out, L, [{ g: A.gsky[10], w: mg }], moonPos, A.R, false, glowAcc, gDes);
    }
    // mean background colour per row (after glows): the cloud sprites melt into it near the horizon
    var skyCol = new Float32Array(H * 3);
    for (y = 0; y < H; y++) {
        var sr = 0, sg = 0, sb = 0;
        for (x = 0, o = y * W * 4; x < W; x++, o += 4) { sr += out[o]; sg += out[o + 1]; sb += out[o + 2]; }
        skyCol[y * 3] = sr / W; skyCol[y * 3 + 1] = sg / W; skyCol[y * 3 + 2] = sb / W;
    }

    // ---- 7. trees and flowers (before the fog so they fade into it)
    if (P.vegetation) {
        try {
            P.vegetation(out, W, H, { season: season, light: [light[0] * dark, light[1] * dark, light[2] * dark],
                                      snow: snowGround, wind: wind, seed: P.seed || 1 });
        } catch (e) { /* vegetation must never break the frame */ }
    }
    return { keyA: KA.name, keyB: KB.name, t: KW[1] ? KW[1].w : 0, keys: KW, light: light, dark: dark, sun: sunPos, moon: moonPos, horizonY: hY, night: night,
             glow: glowAcc, cloudBase: cloudBase, skyCol: skyCol, grey: grey };
}

function starList(A, W, top) {                // deterministic star field, cached per size
    if (!A._stars) A._stars = {};
    var key = W + 'x' + top;
    if (A._stars[key]) return A._stars[key];
    var res = [];
    for (var y = 0; y < top; y++) for (var x = 0; x < W; x++) {
        var h = hash(x, y + 9000, 1);
        if (h > 0.9965) res.push(x, y, h);
    }
    A._stars[key] = res;
    return res;
}

function seasonTint(out, o, s) {
    var r = out[o], g = out[o + 1], b = out[o + 2];
    var l = 0.3 * r + 0.55 * g + 0.15 * b;
    var R = r * s.summer, G = g * s.summer, B = b * s.summer;                                       // summer: as painted
    R += (r * 0.92) * s.spring; G += Math.min(255, g * 1.06) * s.spring; B += (b * 0.95) * s.spring;  // spring: fresher
    R += Math.min(255, r * 1.18 + 22) * s.autumn; G += (g * 0.9) * s.autumn; B += (b * 0.72) * s.autumn; // autumn: ochre
    R += lerp(r, l * 1.02, 0.55) * s.winter; G += lerp(g, l * 0.98, 0.55) * 0.93 * s.winter; B += lerp(b, l, 0.55) * s.winter; // winter: faded
    out[o] = R; out[o + 1] = G; out[o + 2] = B;
}


function drawDisc(out, L, p, r, col, alpha) {
    var x0 = Math.floor(p.x - r - 1), x1 = Math.ceil(p.x + r + 1), y0 = Math.floor(p.y - r - 1), y1 = Math.ceil(p.y + r + 1);
    for (var y = Math.max(0, y0); y <= y1 && y < L.horizonY; y++) {
        for (var x = Math.max(0, x0); x <= x1 && x < L.W; x++) {
            var dx = x + 0.5 - p.x, dy = y + 0.5 - p.y;
            var cov = clamp(r + 0.5 - Math.sqrt(dx * dx + dy * dy), 0, 1);
            if (cov <= 0) continue;
            var a = cov * alpha, o = (y * L.W + x) * 4;
            out[o] = lerp(out[o], col[0], a); out[o + 1] = lerp(out[o + 1], col[1], a); out[o + 2] = lerp(out[o + 2], col[2], a);
        }
    }
}

// limbAngle: direction of the bright limb on screen in degrees (0 = up, 90 = right)
function drawMoon(out, L, p, r, fraction, limbAngle, alpha, dayness) {
    var ang = (limbAngle || 0) * Math.PI / 180;
    var ux = Math.sin(ang), uy = -Math.cos(ang);
    var k = 1 - 2 * clamp(fraction, 0, 1);
    var lit = [246, 242, 232], shade = 0.10 + 0.05 * (1 - dayness);
    for (var y = Math.max(0, Math.floor(p.y - r - 1)); y <= p.y + r + 1 && y < L.horizonY; y++) {
        for (var x = Math.max(0, Math.floor(p.x - r - 1)); x <= p.x + r + 1 && x < L.W; x++) {
            var dx = (x + 0.5 - p.x) / r, dy = (y + 0.5 - p.y) / r;
            var cov = clamp((1 - Math.sqrt(dx * dx + dy * dy)) * r + 0.5, 0, 1);
            if (cov <= 0) continue;
            var u = dx * ux + dy * uy, v = -dx * uy + dy * ux;
            var term = k * Math.sqrt(Math.max(0, 1 - v * v));
            var isLit = clamp((u - term) * r + 0.5, 0, 1);
            var o = (y * L.W + x) * 4, a = cov * alpha;
            for (var c = 0; c < 3; c++) {
                var bg = out[o + c];
                var dk = lerp(bg, lit[c] * 0.55, shade);
                out[o + c] = lerp(bg, lerp(dk, lit[c], isLit), a);
            }
        }
    }
}

// fade < 1: pixel-art dissolve (a stable per-pixel threshold in sprite space)
function drawCloud(out, L, sp, cx, cy, pal, flip, fade, id) {
    var x0 = Math.round(cx), y0 = Math.round(cy);
    if (fade === undefined) fade = 1;
    if (fade <= 0) return;
    for (var y = 0; y < sp.h; y++) {
        var Y = y0 + y;
        if (Y < 0 || Y >= L.horizonY) continue;
        for (var x = 0; x < sp.w; x++) {
            var v = sp.lv[y * sp.w + (flip ? sp.w - 1 - x : x)];
            if (!v) continue;
            if (fade < 1 && hash(x, y, 131 + (id | 0)) >= fade) continue;
            var X = x0 + x;
            if (X < 0 || X >= L.W) continue;
            var o = (Y * L.W + X) * 4, col = pal[v - 1];
            out[o] = col[0]; out[o + 1] = col[1]; out[o + 2] = col[2];
        }
    }
}

function addGlow(out, L, list, p, R, ground, acc, desat) {
    var items = [];
    for (var j = 0; j < list.length; j++) if (list[j].g && list[j].w > 0.002) items.push(list[j]);
    if (!items.length) return;
    var ga = items[0].g, wa = items[0].w, gb = items.length > 1 ? items[1].g : ga, wb = items.length > 1 ? items[1].w : 0;
    var off = GOFF * (wa + wb), extra = items.slice(2);
    var size = R * 2, ox = Math.floor(p.x) - R, oy = Math.floor(p.y) - R;
    var y0 = ground ? L.horizonY : Math.max(0, oy), y1 = ground ? L.H : Math.min(L.horizonY, oy + size);
    var x0 = Math.max(0, ox), x1 = Math.min(L.W, ox + size);
    for (var y = y0; y < y1; y++) {
        var gy = ground ? (y - L.horizonY) : (y - oy);
        var gi = (gy * size + (x0 - ox)) * 3, o = (y * L.W + x0) * 4;
        for (var x = x0; x < x1; x++, gi += 3, o += 4) {
            var r = ga[gi] * wa + gb[gi] * wb - off, g = ga[gi + 1] * wa + gb[gi + 1] * wb - off, b = ga[gi + 2] * wa + gb[gi + 2] * wb - off;
            for (var e = 0; e < extra.length; e++) {
                var ge = extra[e].g, we = extra[e].w;
                r += (ge[gi] - GOFF) * we; g += (ge[gi + 1] - GOFF) * we; b += (ge[gi + 2] - GOFF) * we;
            }
            if (desat) {
                var gm = r > g ? (r > b ? r : b) : (g > b ? g : b);
                if (gm > 0) { r += desat * (gm - r); g += desat * (gm - g); b += desat * (gm - b); }
            }
            if (r) out[o] += r;
            if (g) out[o + 1] += g;
            if (b) out[o + 2] += b;
            if (acc) { var ai = (y * L.W + x) * 3; acc[ai] += r; acc[ai + 1] += g; acc[ai + 2] += b; }
        }
    }
}

function keyframeClouds(A, K, L) {          // clouds exactly as painted (round-trip test)
    var res = [];
    for (var i = 0; i < A.sprites.length; i++) {
        var s = A.sprites[i];
        if (s.frame === K.name) res.push({ s: i, x: s.x - ((NW - L.W) >> 1), y: s.y - (HZ - L.horizonY), flip: false });
    }
    return res;
}

// ------------------------------------------------------------------ fog layer (RGBA with alpha)
// renderFog(A, P, W, H, info, out) -> {active, fog, color}: fog thickest at the horizon
// as a separate straight-alpha layer drawn above the trees, plus a few fog banks with wavy hard-edged
// tops drifting sideways with P.fogPhase (px). Pixel art: row alpha quantized to 1/32 steps, bank tops
// are hard steps with a one-row checker transition. info = render() result (skyCol gives the colour).
// With fog ≈ 0 the buffer is fully transparent and active = false (the scene can skip the layer).
function fogNoise(u, s) {                       // smooth 1-D value noise 0..1
    var i = Math.floor(u), f = u - i, a = hash(i, 17, s), b = hash(i + 1, 17, s);
    f = f * f * (3 - 2 * f);
    return a + (b - a) * f;
}
var FOG_DITH = 7;
var FOG_BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(function (v) { return (v + 0.5) / 16; });
function renderFog(A, P, W, H, info, out) {
    W = Math.max(1, W | 0); H = Math.max(1, H | 0);
    var wx = (P && P.weather) || {};
    var fog = clamp(+wx.fog || 0, 0, 1), n = W * H * 4, x, y, o;
    if (!(fog > 0.01)) { for (o = 0; o < n; o++) out[o] = 0; return { active: false, fog: fog, color: null }; }
    var L = layout(W, H), hY = L.horizonY, ry = Math.max(0, hY - 4);
    var sc = info && info.skyCol && info.skyCol.length >= H * 3 ? info.skyCol : null;
    var fc = sc ? [sc[ry * 3], sc[ry * 3 + 1], sc[ry * 3 + 2]] : [150, 160, 170];
    var fl = 0.3 * fc[0] + 0.55 * fc[1] + 0.15 * fc[2];
    var col = [clamp(lerp(fc[0], fl, 0.6) * 1.05 + 10, 0, 255), clamp(lerp(fc[1], fl, 0.6) * 1.05 + 10, 0, 255),
               clamp(lerp(fc[2], fl, 0.6) * 1.05 + 14, 0, 255)];
    // at night the brightest sky row would lift the ground far above the paintings' night ground:
    // cap the fog luminance at 1.3 × the ground's mean luminance (P.groundLum, given by the scene)
    if (isFinite(P.sunAlt) && P.sunAlt < -6 && isFinite(P.groundLum) && P.groundLum > 0) {
        var cl = 0.3 * col[0] + 0.55 * col[1] + 0.15 * col[2], cap = P.groundLum * 1.3;
        if (cl > cap) { var kc = cap / cl; col = [col[0] * kc, col[1] * kc, col[2] * kc]; }
    }
    var r = Math.round(col[0]), g = Math.round(col[1]), b = Math.round(col[2]);
    var phase = isFinite(P.fogPhase) ? P.fogPhase : 0, seed = (P.seed || 1) | 0;
    var sy = Math.max(0.6, hY / 212);
    // banks: [height px, alpha boost, wavelength px, parallax]
    var BANKS = [[9 * sy, 0.16, 38, 1.0], [19 * sy, 0.10, 61, 0.7], [33 * sy, 0.07, 97, 0.45]];
    // integer bank top rows per column: y >= top ⇔ y >= ceil(top). The top is broken into 16 px
    // steps (±4 px, moving with the bank) and its upper FOG_DITH rows are a 4×4 Bayer ramp, so the bank no longer
    // cuts the tree crowns with one straight line
    var r0 = new Int16Array(W), r1 = new Int16Array(W), r2 = new Int16Array(W), rows = [r0, r1, r2];
    for (var j = 0; j < 3; j++) {
        var B = BANKS[j], rr = rows[j];
        for (x = 0; x < W; x++) {
            var u = (x - phase * B[3]) / B[2];
            var e = 0.6 * fogNoise(u, seed + 31 * j) + 0.4 * fogNoise(u * 2.7 + 5.3, seed + 31 * j + 7);
            var cs = Math.floor((x - phase * B[3]) / 16);
            rr[x] = Math.ceil(hY - B[0] * (0.3 + 0.9 * e)) + Math.round((hash(cs, 23 + j, seed) - 0.5) * 8);
        }
    }
    var b0 = fog * BANKS[0][1], b1 = fog * BANKS[1][1], b2 = fog * BANKS[2][1];
    var lut = new Uint8Array(33);                  // alpha in 1/32 steps (pixel art), capped at 0.92
    for (var q = 0; q <= 32; q++) lut[q] = Math.round(Math.min(q / 32, 0.92) * 255);
    for (y = 0; y < H; y++) {
        var d = (y - hY) / (y < hY ? hY * 0.55 : BAND * 1.4);
        var base = fog * clamp(0.85 - Math.abs(d) * 0.8, 0.12, 0.85);   // v2 fog profile
        var by = (y & 3) << 2;
        for (x = 0, o = y * W * 4; x < W; x++, o += 4) {
            var w = base, th = FOG_BAYER[by | (x & 3)];
            // rows above a bank top: present where the Bayer threshold beats the distance ramp
            var d0 = r0[x] - y, d1 = r1[x] - y, d2 = r2[x] - y;
            if (d0 <= 0 || (d0 <= FOG_DITH && th * (FOG_DITH + 1) > d0)) w += b0;
            if (d1 <= 0 || (d1 <= FOG_DITH && th * (FOG_DITH + 1) > d1)) w += b1;
            if (d2 <= 0 || (d2 <= FOG_DITH && th * (FOG_DITH + 1) > d2)) w += b2;
            var qi = (w * 32 + 0.5) | 0;
            out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = lut[qi > 32 ? 32 : qi];
        }
    }
    return { active: true, fog: fog, color: [r, g, b] };
}

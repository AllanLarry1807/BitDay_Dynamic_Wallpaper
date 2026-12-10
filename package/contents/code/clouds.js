.pragma library
// BitDay — clouds as flat 2-D pixel-art sprites drifting horizontally.
// No perspective, no altitude, no planes.
// Pure and deterministic; the only module state is bounded caches (shapes, deck noise) keyed by all their inputs.
//
// Families (z bottom → top): cirrus (z 1) < nimbostratus deck (z 2) < cumulus (z 3.x: low scud under the deck) <
// cumulonimbus (z 4.x). At level 5 the cumulus have faded out, so the deck alone covers the sky.
//   * cirrus        thin translucent wisps in the upper half of the sky (level 2, fading out by level 4)
//   * cumulus       the paintings' cauliflower clouds; white and few at level 3, grey, many and bigger at level 4
//                   (greyness is one continuous palette parameter; the extra level-4 clouds are the later, bigger
//                   pool slots — a cloud never changes size)
//   * deck          nimbostratus: a horizontally tiling strip covering the whole sky (level 5: no blue pixel),
//                   broken into blobs between levels 4 and 5 (alpha threshold), soft darker rolls
//   * cumulonimbus  only while storm > 0: tower, wide flat anvil spreading downwind, dark flat base, lit flank
// The continuous sky value s = wx.sky ∈ [0, 4] (level = s + 1) sets counts and opacities; a fractional count is the
// opacity of the last pool slot, so a ramp never pops.
//
// Belt: each family has a pool of slots on a belt of width B = W + 2·maxW (maxW = the widest sprite of the family).
// Slot i sits at x = floormod(x0_i + f·driftPx, B) − maxW (whole internal pixels), where x0_i follows a
// low-discrepancy sequence (any prefix of the pool is evenly spread) and f is the family speed factor (one per family,
// so clouds of a family never cross). The wrap count k = floor((x0_i + f·driftPx)/B) is part of the identity: after
// each wrap (always fully off-screen: x ≤ −w or x ≥ W) the slot shows a new cloud.
//
// API (ctx fields marked ? are optional):
//   prepare(ctx) → M          once per displayed minute.
//       ctx = {W, H, L?, wx (vector: sky, storm, precip, wind, windDir ...), base (3 RGB shades, info.cloudBase),
//              skyCol? (Float32Array H·3, info.skyCol), light? (info.light), sun {x, y, alt}, night? (0..1; the
//              module also derives it from sun.alt and takes the max), seed, lateral? (±1, screen direction the
//              clouds move; else from wx.windDir with the §2 sector rule and facingSouth), facingSouth?,
//              glow? (info.glow Int16Array W·H·3), driftPx? (drift at the start of the minute: the glow tint of each
//              sprite is sampled there, so keys stay constant for the whole minute), palPrev? (M.palKey of the
//              previous minute: palette hysteresis)}
//   list(M, driftPx) → [{id, key, x, y, w, h, opacity, z, family}]   every tick (cheap, no raster). Only sprites
//       that overlap the screen. `id` = stable slot ('c7', 'i2', 'b0'); `key` changes only when the raster must.
//   sprite(M, id, key) → {w, h, buf}           RGBA (Uint8ClampedArray w·h·4, straight alpha), only when key changed.
//   deck(M) → null | {w, h, buf, y0, opacity, key}   nimbostratus strip, w = tile width (≥ W, tiles seamlessly);
//       QML draws it at x = deckX(M, driftPx) and x + w. `key` changes only when the raster must.
//   deckX(M, driftPx) → integer in (−w, 0]
//   stormBases(M, driftPx) → [{x, y, x0, x1}]   lightning origins (base centre + base extent) of the cumulonimbi
//       that list() returns on screen.
//   driftRate(wx, lateral, W) → internal px per second (signed) at which the scene integrates driftPx.
//   lateralOf(windDir, facingSouth) → ±1.
//   composite(M, driftPx, out) → list   draws everything into an RGBA screen buffer (node previews, animations off).
//   levels(sky, storm) → per-family counts / opacities (exported for tests).

var FAM_SPEED = { i: 0.55, c: 1.0, b: 0.7, d: 0.4 };   // speed factor per family (deck: x offset factor)
var Z = { i: 1, d: 2, c: 3, b: 4 };
var MAXW = { i: 150, c: 160, b: 320 };                // belt margin per family at u = 1: no sprite is wider (enforced)
var GREY_Q = 24;                                      // greyness buckets (a 0.02 / min sky ramp → 1 step / 2 min)
var DECK_L4 = 0.45;                                   // deck opacity at level 4 (user's choice)
var DECK_Q = 64;                                      // deck coverage buckets
var GLOW_Q = 14;                                      // glow tint quantum (0..255 units)
var GLOW_MIN = 6;
var PAL_HYST = 2;                                     // palette hysteresis (quantized units of 4)

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function lerp(a, b, t) { return a + (b - a) * t; }
function smooth(e0, e1, x) { var t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }
function fmod(a, b) { return a - Math.floor(a / b) * b; }
function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
function hash(x, y, s) {                                 // deterministic 0..1 (same as renderer.js)
    var h = (x * 374761393 + y * 668265263 + s * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = h ^ (h >>> 16);
    return (h >>> 0) / 4294967296;
}
function layout(W, H) {
    var horizonY = H - 58;
    return { W: W, H: H, horizonY: horizonY, skyH: horizonY, yScale: Math.max(40, horizonY - 20), xScale: W * 0.0036 };
}
function lum(c) { return 0.3 * c[0] + 0.55 * c[1] + 0.15 * c[2]; }
var LITTLE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
function pack(r, g, b, a) {
    r = r < 0 ? 0 : (r > 255 ? 255 : Math.round(r)); g = g < 0 ? 0 : (g > 255 ? 255 : Math.round(g));
    b = b < 0 ? 0 : (b > 255 ? 255 : Math.round(b)); a = a === undefined ? 255 : a;
    return LITTLE ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

// ------------------------------------------------------------------ wind
function lateralOf(windDir, facingSouth) {
    var idx = ((Math.round(num(windDir, 270) / 22.5) % 16) + 16) % 16;
    var towardWest = idx <= 7;                             // from N..SSE → moves toward the west
    var westIsRight = facingSouth !== false;               // viewer faces south: west = right
    return (towardWest === westIsRight) ? 1 : -1;
}
function driftRate(wx, lateral, W) {
    var wind = clamp(num(wx && wx.wind, 0.15), 0, 1);
    return (lateral < 0 ? -1 : 1) * (num(W, 480) / 480) * (0.03 + 1.5 * wind);
}

// ------------------------------------------------------------------ level table (continuous sky s ∈ [0, 4])
// counts are expected clouds on a 480-px-wide screen; the pool is scaled to the belt and the screen width.
function levels(sky, storm) {
    var s = clamp(num(sky, 0), 0, 4), st = clamp(num(storm, 0), 0, 1);
    var ci = s <= 1 ? 4 * s : (s <= 2 ? 4 - 2 * (s - 1) : (s <= 3 ? 2 - 2 * (s - 2) : 0));
    var cu = s <= 1 ? 0 : (s <= 2 ? 4.5 * (s - 1) : (s <= 3 ? 4.5 + 9.5 * (s - 2) : 14));
    // level 5 (overcast) keeps the grey cumulus of level 4, drawn over the nimbostratus deck (user's choice)
    // level 4 (very cloudy): the whole deck at 45 % opacity, the blue sky showing through (a threatening sky, not grey
    // cumulus on a bright blue background); level 5: the opaque deck. `deck` is the deck's opacity; it never has holes.
    var deck = s <= 2 ? 0 : (s <= 3 ? DECK_L4 * smooth(2.0, 3.0, s) : DECK_L4 + (1 - DECK_L4) * smooth(3.0, 3.97, s));
    var grey = Math.max(smooth(2.0, 3.0, s), 0.75 * smooth(0, 0.6, st));
    var cb = st > 0 ? 2 : 0;                              // belt slots (≈ 1–2 on screen); the storm ramp is the opacity
    cu *= 1 - 0.4 * smooth(0.2, 0.8, st);                 // the towers dominate a storm sky
    return { s: s, storm: st, ciN: ci, ciA: s > 0 ? 1 : 0, cuN: cu, cuA: s > 1 ? 1 : 0, grey: grey, deck: deck,
             cbN: cb, cbA: st > 0 ? smooth(0, 0.25, st) * smooth(2.95, 3.0, s) : 0 };   // storm needs level ≥ 4 (safety)
}

// ------------------------------------------------------------------ palettes
// Every palette is a list of RGB levels from the lightest to the darkest. Night (sun below −4°): luminance-based
// grey-blue (G ≥ R, a slight blue lift), never the keyframes' mauve.
function nightize(c, nw, k) {
    if (nw <= 0) return c;
    var l = 62 * k + 0.3 * lum(c);                         // moonlit level: absolute (the night keyframes are too dark)
    var g = [l * 0.9, l * 0.97, l * 1.1];
    return [lerp(c[0], g[0], nw), lerp(c[1], g[1], nw), lerp(c[2], g[2], nw)];
}
function greyOf(c, k, t) {                               // cool grey of luminance lum(c)·k, mixed with c by (1 − t)
    var l = lum(c) * k;
    return [lerp(c[0], l * 0.95, t), lerp(c[1], l * 0.98, t), lerp(c[2], l * 1.07, t)];
}
function qc(c) { return [clamp(Math.round(c[0] / 4), 0, 63), clamp(Math.round(c[1] / 4), 0, 63), clamp(Math.round(c[2] / 4), 0, 63)]; }

// ------------------------------------------------------------------ prepare
function prepare(ctx) {
    ctx = ctx || {};
    var W = ctx.W | 0, H = ctx.H | 0, L = ctx.L || layout(W, H), hY = L.horizonY, skyH = Math.max(20, hY);
    var wx = ctx.wx || {};
    var lv = levels(wx.sky, wx.storm);
    var precip = clamp(num(wx.precip, 0), 0, 1);
    var seed = (ctx.seed | 0) || 1;
    var u = clamp(Math.sqrt((W / 480) * (skyH / 212)), 0.5, 3);
    var lateral = ctx.lateral === 1 || ctx.lateral === -1 ? ctx.lateral : lateralOf(wx.windDir, ctx.facingSouth !== false && ctx.facingSouth !== 0);
    var sun = ctx.sun || { x: W / 2, y: 0, alt: 45 };
    var sunAlt = num(sun.alt, 45);
    // night palette weight: red afterglow just after sunset is kept (painting 09), fully grey-blue by −6.5°
    var nw = Math.max(smooth(-3, -6.5, sunAlt), clamp(num(ctx.night, 0), 0, 1) * smooth(0, -6.5, sunAlt));
    var base = ctx.base || [[240, 252, 250], [222, 225, 255], [211, 225, 255]];
    // haze colours per row (cloud pixels near the horizon melt into the sky; also the deck's row colours)
    var y, c, sky = new Float32Array(Math.max(1, hY) * 3);
    for (y = 0; y < hY; y++) for (c = 0; c < 3; c++) {
        var v = ctx.skyCol ? ctx.skyCol[y * 3 + c] : [110, 200, 245][c] * (1 - 0.85 * nw);
        sky[y * 3 + c] = Math.round(v / 4) * 4;
    }
    // night haze must not bring mauve back: the haze colour is greyed at night
    if (nw > 0) for (y = 0; y < hY; y++) {
        var hc = [sky[y * 3], sky[y * 3 + 1], sky[y * 3 + 2]], hl0 = lum(hc), gq = lerpC(hc, [hl0 * 0.9, hl0 * 0.97, hl0 * 1.1], nw);
        sky[y * 3] = gq[0]; sky[y * 3 + 1] = gq[1]; sky[y * 3 + 2] = gq[2];
    }
    // under the nimbostratus deck the sun is hidden: the clouds' keyframe colours (pink at sunset, white at noon)
    // fade to a neutral grey with the deck coverage
    var nb = lv.deck > 0 ? base.map(function (bc) { return lerpC(bc, greyOf(bc, 0.75, 1), lv.deck); }) : base;
    // storm / rain darkening of everything except cirrus
    var dk = 1 - 0.18 * precip - 0.22 * lv.storm;
    // palettes, quantized (raster keys); hysteresis against the previous minute
    var g = Math.round(lv.grey * GREY_Q) / GREY_Q;
    var cuPal = cumulusPalette(nb, g, dk, nw, sunAlt);
    var ciPal = [nightize(lerpC(base[0], [255, 255, 255], 0.3), nw, 1.5), nightize(lerpC(base[1], [255, 255, 255], 0.2), nw, 1.2)];
    var cbPal = cbPalette(nb, dk, nw, lv.storm);
    // the deck's own body colour comes from the ungreyed keyframes (its row colours already follow the background)
    var deckBody = lv.deck > 0 ? cumulusPalette(base, g, dk, nw, sunAlt)[1] : cuPal[1];
    if (lv.deck > 0) {
        // a cumulonimbus under the deck is lit like the deck: its lightest level at most ~1.25 × the deck body luminance
        // (the whole palette scaled, so its shading is kept), weighted by the deck coverage
        var dL = deckBodyLum(sky, hY, deckBody, nw, precip, lv.storm), cbL = lum(cbPal[0]);
        if (cbL > 1.25 * dL) {
            var kf = lerp(1, 1.25 * dL / cbL, lv.deck);
            for (var j = 0; j < cbPal.length; j++) cbPal[j] = [cbPal[j][0] * kf, cbPal[j][1] * kf, cbPal[j][2] * kf];
        }
    }
    var palQ = [];
    [cuPal, ciPal, cbPal].forEach(function (P) { P.forEach(function (c) { var t = qc(c); palQ.push(t[0], t[1], t[2]); }); });
    if (typeof ctx.palPrev === 'string') {
        var pp = ctx.palPrev.split('.'), close = pp.length === palQ.length;
        for (j = 0; close && j < palQ.length; j++) if (!(Math.abs((+pp[j]) - palQ[j]) <= PAL_HYST)) close = false;
        if (close) for (j = 0; j < palQ.length; j++) palQ[j] = +pp[j];
    }
    var palKey = palQ.join('.');
    var pal = [];
    for (j = 0; j < palQ.length; j += 3) pal.push([palQ[j] * 4, palQ[j + 1] * 4, palQ[j + 2] * 4]);
    // light direction: from the sun's screen position only (the same for every cloud of the minute: no shading flip
    // while a cloud drifts). High sun: upper-left like the paintings; night: soft light from the upper left.
    var lx;
    if (sunAlt > -4) {
        lx = clamp((num(sun.x, W / 2) - W / 2) / (0.45 * W), -1, 1) * clamp(1.4 - sunAlt / 60, 0.3, 1);
        lx = clamp(lx - 0.35 * smooth(25, 55, sunAlt), -1, 1);
    } else lx = -0.4;
    lx = Math.round(lx * 4) / 4;
    var M = {
        W: W, H: H, L: L, hY: hY, skyH: skyH, u: u, seed: seed, lv: lv, lateral: lateral, nw: nw, lx: lx, precip: precip,
        pal: pal, palKey: palKey, deckBody: deckBody, light: lx + ',' + Math.round(nw * 4) + ',' + g, sky: sky,
        glow: ctx.glow || null, sun: { x: num(sun.x, W / 2), y: num(sun.y, 0), alt: sunAlt },
        drift0: num(ctx.driftPx, 0), fam: {}, _keys: {}, _deck: null
    };
    // families: pool sizes from the expected on-screen counts and the belt / screen widths
    var scaleN = W / (480 * u);
    // belt counts are whole numbers at the 5 slider levels (sky 0..4), interpolated in between, so a steady manual
    // level never shows a half-transparent cloud
    var snap = function (key, maxW, cap) {
        var B = W + 2 * maxW, s0 = Math.floor(lv.s), s1 = Math.min(4, s0 + 1), t = lv.s - s0;
        var n0 = Math.min(cap, Math.round(levels(s0, lv.storm)[key] * scaleN * B / W));
        var n1 = Math.min(cap, Math.round(levels(s1, lv.storm)[key] * scaleN * B / W));
        return (n0 + (n1 - n0) * t) * W / B;
    };
    famSetup(M, 'i', MAXW.i * u, snap('ciN', MAXW.i * u, 8), lv.ciA, 8);
    famSetup(M, 'c', MAXW.c * u, snap('cuN', MAXW.c * u, 24), lv.cuA, 24);
    famSetup(M, 'b', MAXW.b * u, lv.cbN * Math.max(1, W / (520 * u)) * W / (W + 2 * MAXW.b * u), lv.cbA, 4);
    M.cbOn = lv.storm > 0 && lv.cbA > 0;
    return M;
}
function lerpC(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
// cumulus: [highlight, body, shade, base]; g = greyness (0 white fair weather … 1 grey heavy cumulus)
function cumulusPalette(nb, g, dk, nw, sunAlt) {
    var hl = nb[0], bo = nb[1], sh = nb[2];
    var baseC = lerpC(sh, greyOf(sh, 0.8, 1), 0.5);
    baseC = [baseC[0] * 0.9, baseC[1] * 0.9, baseC[2] * 0.93];
    var gh = greyOf(hl, 0.9, 0.85), gb = greyOf(bo, 0.74, 0.92), gs = greyOf(sh, 0.6, 0.95), gB = greyOf(sh, 0.47, 1);
    var out = [lerpC(hl, gh, g), lerpC(bo, gb, g), lerpC(sh, gs, g), lerpC(baseC, gB, g)];
    // golden hour (sun 0–12°): grey clouds keep part of the warm keyframe light on their lit tops
    var gw = g > 0 ? 0.35 * (1 - nw) * smooth(-2, 1, num(sunAlt, 45)) * (1 - smooth(10, 14, num(sunAlt, 45))) : 0;
    if (gw > 0) out[0] = lerpC(out[0], hl, gw);
    var d = lerp(1, dk, 0.5 + 0.5 * g);
    for (var i = 0; i < 4; i++) out[i] = [out[i][0] * d, out[i][1] * d, out[i][2] * d];
    var NK = [1.45, 1.1, 0.9, 0.72];
    if (nw > 0) for (i = 0; i < 4; i++) out[i] = nightize(out[i], nw, NK[i] * (1 - 0.22 * g) * d);
    return out;
}
// cumulonimbus: [highlight (lit flank / anvil top), light, mid, dark, base]
function cbPalette(nb, dk, nw, storm) {
    var hl = nb[0];
    var lit = lerpC(hl, greyOf(hl, 0.96, 1), 0.35);
    var light = lerpC(greyOf(nb[1], 0.82, 0.9), lit, 0.15);
    var mid = greyOf(nb[1], 0.62, 1), dark = greyOf(nb[2], 0.46, 1), baseC = greyOf(nb[2], 0.33, 1);
    var out = [lit, light, mid, dark, baseC];
    var d = lerp(1, dk, 0.6);
    for (var i = 0; i < 5; i++) out[i] = [out[i][0] * d, out[i][1] * d, out[i][2] * d * 1.02];
    var NK = [1.4, 1.12, 0.92, 0.75, 0.58];
    if (nw > 0) for (i = 0; i < 5; i++) out[i] = nightize(out[i], nw, NK[i] * d);
    return out;
}
var PAL_CU = 0;                                          // offset of the cumulus palette in M.pal

var PHI1 = 0.6180339887498949;
function famSetup(M, f, maxW, n, alpha, cap) {
    var W = M.W, B = Math.ceil(W + 2 * maxW);
    var nb = n * B / W;                                    // pool count on the belt
    nb = Math.min(nb, cap);
    // plateaus at whole slots: a steady sky never leaves a half-transparent cloud; ramps still fade continuously
    var fl = Math.floor(nb);
    nb = fl + smooth(0.38, 0.62, nb - fl);
    var o1 = hash(M.seed, f.charCodeAt(0), 77);
    M.fam[f] = { maxW: Math.ceil(maxW), B: B, n: nb, alpha: alpha, x0: function (i) { return fmod(o1 + i * PHI1, 1) * B; }, cap: cap };
}

// ------------------------------------------------------------------ identities
// identity of slot i of family f after wrap k: shape seed, size, vertical placement
function identity(M, f, i, k) {
    var s = M.seed, h1 = hash(i * 31 + f.charCodeAt(0), k, s + 101), h2 = hash(i * 37 + f.charCodeAt(0), k, s + 211);
    var h3 = hash(i * 41 + f.charCodeAt(0), k, s + 307), h4 = hash(i * 43 + f.charCodeAt(0), k, s + 401);
    var u = M.u, skyH = M.skyH, hY = M.hY, id = { seed: (Math.floor(h1 * 1e6) + i * 7919 + k * 104729) | 0 };
    if (f === 'c') {
        // depth d: near clouds are bigger and higher. Slots ≥ 6 (only present from level 3.3 on) are bigger.
        var big = i >= 6, d = h2;
        var mw = big ? lerp(46, 104, Math.pow(h3, 0.8)) : lerp(22, 60, Math.pow(h3, 1.3));
        mw *= (0.75 + 0.35 * d) * u;
        id.mw = Math.max(8, Math.round(mw));
        id.baseY = Math.round(hY - skyH * lerp(0.1, big ? 0.5 : 0.42, d) - (big ? 0 : 0));
        id.depth = d;
    } else if (f === 'i') {
        id.len = Math.round(lerp(50, 140, h3) * u);
        id.topY = Math.round(skyH * lerp(0.05, 0.37, h2));
        id.depth = h2;
    } else {
        // a far storm ("Loin", storm 0.5) is a smaller cloud sitting lower on the horizon; a near one ("Proche", 1) full size
        var near = clamp((num(M.lv.storm, 1) - 0.5) / 0.5, 0, 1), ks = 0.6 + 0.4 * near;
        id.baseW = Math.round(lerp(52, 68, h3) * u * ks);
        id.towerH = Math.round(Math.min(skyH * lerp(0.46, 0.6, h2), lerp(98, 128, h2) * u) * ks);
        id.anvilW = Math.round(lerp(140, 195, h4) * u * ks);
        id.baseY = Math.round(hY - skyH * lerp(0.14, 0.2, h4) * (0.7 + 0.3 * near));   // bolts still show under the base
        id.depth = h2;
        var capW = 0.7 * M.W;                                // narrow (portrait) screens: the whole cloud scales down
        if (id.anvilW > capW) {
            var kc = capW / id.anvilW;
            id.anvilW = Math.round(capW); id.baseW = Math.round(id.baseW * kc); id.towerH = Math.round(id.towerH * Math.max(kc, 0.8));
        }
    }
    return id;
}

// sprite geometry of an identity (cached shapes) → {w, h, ax (anchor x from the sprite's left), ay (anchor row)}
var _shapes = {}, _shapeN = 0;
function shapeFor(M, f, id) {
    var key = f + id.seed + ':' + (id.mw || id.len || 0) + ':' + (id.baseW || 0) + ':' + (id.towerH || 0) + ':' + (id.anvilW || 0) + ':' + (f === 'b' ? M.lateral : 0);
    var s = _shapes[key];
    if (s) return s;
    if (_shapeN > 256) { _shapes = {}; _shapeN = 0; }
    s = f === 'c' ? cumulusShape(id.seed, id.mw) : (f === 'i' ? cirrusShape(id.seed, id.len) : cbShape(id.seed, id, M.lateral));
    s.key = key;
    _shapes[key] = s; _shapeN++;
    return s;
}

// ------------------------------------------------------------------ list (per tick)
function slotInfo(M, f, i, driftPx) {
    var F = M.fam[f], pos = F.x0(i) + FAM_SPEED[f] * driftPx;
    var k = Math.floor(pos / F.B), x = Math.floor(pos - k * F.B) - F.maxW;
    return { k: k, x: x };
}
function keyFor(M, f, i, k) {
    var ck = f + i + ':' + k, e = M._keys[ck];
    if (e) return e;
    var id = identity(M, f, i, k), shp = shapeFor(M, f, id), mw = M.fam[f].maxW, tries = 0;
    while (shp.w > mw && tries < 8) {                      // the wrap must stay off-screen: shrink until it fits
        var sc = mw / shp.w * 0.97;
        if (f === 'c') id.mw = Math.max(6, Math.floor(id.mw * sc));
        else if (f === 'i') id.len = Math.max(10, Math.floor(id.len * sc));
        else { id.baseW = Math.max(10, Math.floor(id.baseW * sc)); id.anvilW = Math.max(20, Math.floor(id.anvilW * sc)); id.towerH = Math.max(20, Math.floor(id.towerH * sc)); }
        shp = shapeFor(M, f, id); tries++;
    }
    var yTop = f === 'i' ? id.topY : id.baseY - shp.ay;
    // glow tint: sampled at the slot's position at the start of the minute (constant for the minute)
    var gl = '';
    if (M.glow && f !== 'i' && !(M.lv.deck >= 0.5)) {   // under the deck the sun's glow does not reach the clouds
        var p0 = slotInfo(M, f, i, M.drift0);
        gl = glowSample(M, p0.x + shp.w * 0.5, yTop + shp.h * 0.4);
    }
    var lt = f === 'c' ? M.light : (f === 'i' ? M.light.split(',')[1] : M.light.split(',')[0] + ',' + M.light.split(',')[1]);
    var palPart = f === 'c' ? M.palKey.split('.').slice(0, 12).join('.') : (f === 'i' ? M.palKey.split('.').slice(12, 18).join('.') : M.palKey.split('.').slice(18).join('.'));
    e = { id: id, shp: shp, y: yTop, key: shp.key + '|' + yTop + '|' + lt + '|' + palPart + '|' + gl };
    // bounded per-M cache
    M._keys[ck] = e;
    return e;
}
function glowSample(M, cx, cy) {
    var G = M.glow, W = M.W, hY = M.hY;
    var X = clamp(Math.round(cx), 0, W - 1), Y = clamp(Math.round(cy), 0, hY - 1), o = (Y * W + X) * 3;
    var r = G[o], g = G[o + 1], b = G[o + 2];
    if (Math.max(r, g, b) < GLOW_MIN) return '';
    return Math.round(r / GLOW_Q) + '.' + Math.round(g / GLOW_Q) + '.' + Math.round(b / GLOW_Q);
}

function list(M, driftPx) {
    var out = [];
    if (!M) return out;
    driftPx = num(driftPx, 0);
    var order = ['i', 'c', 'b'];
    for (var fi = 0; fi < 3; fi++) {
        var f = order[fi], F = M.fam[f];
        if (!F || F.n <= 0 || F.alpha <= 0) continue;
        if (f === 'b' && !M.cbOn) continue;
        var n = Math.ceil(F.n);
        for (var i = 0; i < n; i++) {
            var op = clamp(F.n - i, 0, 1) * F.alpha;
            if (op <= 0.003) continue;
            var si = slotInfo(M, f, i, driftPx), e = keyFor(M, f, i, si.k), shp = e.shp;
            if (si.x >= M.W || si.x + shp.w <= 0) continue;
            var y = e.y;
            if (y >= M.hY || y + shp.h <= 0) continue;
            out.push({ id: f + i, key: e.key, x: si.x, y: y, w: shp.w, h: shp.h, opacity: op,
                       z: Z[f] + 0.01 * e.id.depth + 0.0001 * i, family: f, k: si.k });
        }
    }
    // a cumulus behind a cumulonimbus whose top reaches the anvil would poke out above it (the tower seems to pierce the
    // anvil): while it overlaps the storm cloud's box by more than 20 % of its width it leaves the list (QML fades it out
    // as a ghost over OPACITY_EASE and back in when it reappears: one fade each way, not a target that changes on every
    // pixel step, which would keep the opacity animation — and the frames — running while it passes behind)
    if (M.cbOn) {
        var bs = [];
        for (var j = 0; j < out.length; j++) if (out[j].family === 'b') bs.push(out[j]);
        for (j = 0; bs.length && j < out.length; j++) {
            var c = out[j];
            if (c.family !== 'c') continue;
            var keep = 1;
            for (var q = 0; q < bs.length; q++) {
                var b = bs[q];
                if (c.y >= b.y + 0.15 * b.h) continue;
                var ov = Math.min(c.x + c.w, b.x + b.w) - Math.max(c.x, b.x);
                if (ov <= 0) continue;
                if (ov > 0.2 * c.w && b.opacity > 0.3) keep = 0;
            }
            c.opacity *= keep;
        }
        for (j = out.length - 1; j >= 0; j--) if (out[j].opacity <= 0.003) out.splice(j, 1);
    }
    out.sort(function (a, b) { return a.z - b.z; });
    return out;
}

function stormBases(M, driftPx) {
    var res = [];
    if (!M || !M.cbOn) return res;
    var L = list(M, driftPx);
    for (var j = 0; j < L.length; j++) {
        var it = L[j];
        if (it.family !== 'b' || it.opacity < 0.2) continue;
        var shp = keyFor(M, 'b', +it.id.slice(1), it.k).shp;
        var cx = it.x + shp.ax;
        if (cx < 0 || cx >= M.W) continue;
        res.push({ x: cx, y: it.y + shp.ay, x0: it.x + shp.ax - shp.bw, x1: it.x + shp.ax + shp.bw });
    }
    return res;
}

// ------------------------------------------------------------------ sprite raster (only when the key changed)
function sprite(M, id, key) {
    var f = String(id).charAt(0), parts = String(key).split('|');
    var shp = _shapes[parts[0]];
    if (!shp) {                                            // cache evicted: rebuild from the identity in M
        var i = +String(id).slice(1);
        for (var ck in M._keys) if (M._keys[ck].key === key) { shp = shapeFor(M, f, M._keys[ck].id); break; }
        if (!shp) return { w: 1, h: 1, buf: new Uint8ClampedArray(4) };
    }
    var yTop = +parts[1], lt = parts[2].split(','), pq = parts[3].split('.').map(function (v) { return (+v) * 4; });
    var gl = parts[4] ? parts[4].split('.').map(function (v) { return (+v) * GLOW_Q; }) : null;
    var pal = [];
    for (var j = 0; j + 2 < pq.length; j += 3) pal.push([pq[j], pq[j + 1], pq[j + 2]]);
    if (f === 'c') return rasterCumulus(M, shp, yTop, pal, +lt[0], +lt[2], gl);
    if (f === 'i') return rasterCirrus(M, shp, yTop, pal);
    return rasterCb(M, shp, yTop, pal, +lt[0], gl);
}

// per-row colours of a palette, hazed toward the sky row colour near the horizon, plus the glow tint
function rowColours(M, pal, yTop, h, hazeK, gl) {
    var n = pal.length, RC = new Uint32Array(h * n), hY = M.hY, sky = M.sky, band = Math.max(6, 0.14 * M.skyH);
    for (var y = 0; y < h; y++) {
        var Y = clamp(yTop + y, 0, hY - 1);
        var haze = hazeK * clamp(1 - (hY - Y) / band, 0, 1);
        var gk = gl ? 0.5 * (1 - haze) : 0;
        for (var k = 0; k < n; k++) {
            var c = pal[k];
            var r = lerp(c[0], sky[Y * 3], haze), g = lerp(c[1], sky[Y * 3 + 1], haze), b = lerp(c[2], sky[Y * 3 + 2], haze);
            if (gk) {
                var gm = Math.max(gl[0], gl[1], gl[2]);
                r += (0.3 * gl[0] + 0.7 * gm) * gk; g += (0.3 * gl[1] + 0.7 * gm) * gk; b += (0.3 * gl[2] + 0.7 * gm) * gk;
            }
            RC[y * n + k] = pack(r, g, b, 255);
        }
    }
    return RC;
}

// ellipse span on row y (pixel centres)
function spanOf(cx, cy, rx, ry, y, out) {
    var dy = (y + 0.5 - cy) / ry, dd = 1 - dy * dy;
    if (dd <= 0) { out[0] = 1; out[1] = 0; return; }
    var half = rx * Math.sqrt(dd);
    out[0] = Math.ceil(cx - half - 0.5); out[1] = Math.floor(cx + half - 0.5);
}
// ownership map: later puffs in front. Returns Int16Array w·h (−1 = sky). clipRow: the last row of clipped puffs,
// a number (flat base) or an Int16Array per column (rounded base ends)
function ownership(P, w, h, clipRow) {
    var own = new Int16Array(w * h).fill(-1), sp = [0, 0], perCol = clipRow !== undefined && typeof clipRow !== 'number';
    for (var i = 0; i < P.length; i++) {
        var p = P[i], ya = Math.max(0, Math.floor(p.cy - p.ry)), yb = Math.min(h - 1, Math.ceil(p.cy + p.ry));
        if (p.clip && clipRow !== undefined && !perCol) yb = Math.min(yb, clipRow);
        for (var y = ya; y <= yb; y++) {
            spanOf(p.cx, p.cy, p.rx, p.ry, y, sp);
            var xa = sp[0] < 0 ? 0 : sp[0], xb = sp[1] > w - 1 ? w - 1 : sp[1];
            if (xb < xa) continue;
            if (p.clip && perCol) { for (var x = xa; x <= xb; x++) if (y <= clipRow[x]) own[y * w + x] = i; }
            else own.fill(i, y * w + xa, y * w + xb + 1);
        }
    }
    return own;
}

// ------------------------------------------------------------------ volumetric shading helpers
// Clouds are shaded from their SILHOUETTE, not per puff: the mask is box-blurred (2 passes ≈ gaussian) and the
// blurred field's gradient gives a smooth normal (lit rim toward the light, flat body inside, shaded underside), so
// small bumps only shape the outline instead of each getting its own cap ("pile of stones"). The major lobes add
// one lit crescent where a front lobe's top meets a lobe behind it (the paintings' inner caps).
function boxBlur(src, w, h, r, tmp) {                  // in place: src → src (tmp scratch), zero outside
    var x, y, acc, n = 2 * r + 1;
    for (y = 0; y < h; y++) {
        var row = y * w; acc = 0;
        for (x = 0; x < r && x < w; x++) acc += src[row + x];
        for (x = 0; x < w; x++) {
            if (x + r < w) acc += src[row + x + r];
            tmp[row + x] = acc / n;
            if (x - r >= 0) acc -= src[row + x - r];
        }
    }
    for (x = 0; x < w; x++) {
        acc = 0;
        for (y = 0; y < r && y < h; y++) acc += tmp[y * w + x];
        for (y = 0; y < h; y++) {
            if (y + r < h) acc += tmp[(y + r) * w + x];
            src[y * w + x] = acc / n;
            if (y - r >= 0) acc -= tmp[(y - r) * w + x];
        }
    }
}
function blurredMask(own, w, h, r) {
    var B = new Float32Array(w * h), T = new Float32Array(w * h);
    for (var i = 0; i < w * h; i++) B[i] = own[i] >= 0 ? 1 : 0;
    var r1 = Math.max(1, Math.round(r * 0.7));
    boxBlur(B, w, h, r1, T); boxBlur(B, w, h, r1, T);
    return B;
}
// 1-px checker on SHORT transitions only: a pixel whose upper (or left) neighbour is lighter takes that lighter
// level on every other pixel, but only where that boundary runs ≤ maxRun px (along x for the upper neighbour, along
// y for the left one) — it softens the stair steps of curved edges, while a long flat boundary stays a clean line
// instead of a 1-px comb (zipper). Levels below minV (highlight caps) are never dithered: clean caps.
function ditherEdges(lv, w, h, minV, maxRun) {
    var src = lv.slice ? lv.slice() : new Int8Array(lv), x, y, o, v, k, n = w * h;
    minV = minV || 1; maxRun = maxRun || 4;
    // boundary marks (upper / left neighbour lighter), then the length of each mark run (along x / along y)
    var hb = new Uint8Array(n), vb = new Uint8Array(n);
    for (y = 1; y < h; y++) for (x = 1, o = y * w + 1; x < w; x++, o++) {
        v = src[o];
        if (v < minV) continue;
        var up = src[o - w], le = src[o - 1];
        if (up >= 0 && up < v) hb[o] = 1;
        if (le >= 0 && le < v) vb[o] = 1;
    }
    for (y = 1; y < h; y++) for (x = 1; x < w;) {          // hb runs → run length (capped 255) in place
        o = y * w + x;
        if (!hb[o]) { x++; continue; }
        for (k = x; k < w && hb[y * w + k]; k++) { /* run */ }
        var rl = Math.min(255, k - x);
        for (; x < k; x++) hb[y * w + x] = rl;
    }
    for (x = 1; x < w; x++) for (y = 1; y < h;) {
        o = y * w + x;
        if (!vb[o]) { y++; continue; }
        for (k = y; k < h && vb[k * w + x]; k++) { /* run */ }
        var rv = Math.min(255, k - y);
        for (; y < k; y++) vb[y * w + x] = rv;
    }
    for (y = 1; y < h; y++) for (x = 1 + ((y + 1) & 1), o = y * w + x; x < w; x += 2, o += 2) {   // (x + y) even only
        if (hb[o] && hb[o] <= maxRun) lv[o] = src[o - w];
        else if (vb[o] && vb[o] <= maxRun && ((x >> 1) + y) & 1) lv[o] = src[o - 1];
    }
}

// ------------------------------------------------------------------ cumulus
// Shape in sprite pixels (y down). The main clump is mw wide; base row = ay. Puffs back → front; `major` lobes
// carry the inner caps, bumps only shape the outline.
function cumulusShape(seed, mw) {
    var r = function (k) { return hash(seed, k, 9173); };
    var P = [], i, j;
    var add = function (x, y, rx, ry, kind, clip, depth, major) {
        var p = { x: x, y: y, rx: rx, ry: ry, kind: kind, clip: clip, depth: depth, major: !!major }; P.push(p); return p;
    };
    // base lobes (front)
    var nb = 2 + Math.floor(r(1) * 2.5) + (mw > 55 ? 1 : 0), span = mw * (0.8 + 0.12 * r(2));
    for (i = 0; i < nb; i++) {
        var end = i === 0 || i === nb - 1;
        var rad = span / nb * (0.58 + 0.2 * r(10 + i)) * (end ? 0.82 : 1);
        var cx = -span / 2 + (i + 0.5) / nb * span + (r(20 + i) - 0.5) * span / nb * 0.25;
        var cy = -rad * (end ? 0.7 + 0.3 * r(30 + i) : 0.5 + 0.2 * r(30 + i));
        add(cx, cy, rad * 1.15, rad, 0, true, 3 + 0.1 * r(35 + i), true);
    }
    // dome (behind): 1–2 big lobes, the biggest near the middle; sometimes a smaller crown on it
    var nd = 1 + (r(3) < 0.55 ? 1 : 0), dc = (r(4) - 0.5) * 0.3 * mw;
    for (i = 0; i < nd; i++) {
        var rd = mw * (0.21 + 0.07 * r(40 + i)) * (i ? 0.78 : 1);
        var dx = dc + (nd > 1 ? (i ? 1 : -1) * mw * (0.12 + 0.08 * r(45)) : 0);
        var dy = -rd * (1.0 + 0.35 * r(60 + i));
        add(dx, dy, rd * 1.08, rd, 0, true, 1 + 0.2 * r(65 + i) + (i ? 0.3 : 0), true);
    }
    if (r(5) < 0.5) {
        var d0 = P[nb], tr = d0.ry * (0.45 + 0.15 * r(6));
        add(d0.x + (r(7) - 0.5) * d0.rx * 0.7, d0.y - d0.ry + tr * 0.75, tr * 1.1, tr, 0, true, 0.8, true);
    }
    // outline bumps on the upper arc of the bigger lobes (one level)
    var roots = P.slice();
    for (i = 0; i < roots.length; i++) {
        var p = roots[i], rr = Math.min(p.rx, p.ry);
        if (rr < 5) continue;
        var nk = 2 + Math.floor(r(70 + i) * 2.5);
        for (j = 0; j < nk; j++) {
            var th = Math.PI * (0.98 + 1.04 * (j + 0.5 + (r(80 + i * 5 + j) - 0.5) * 0.7) / nk);
            var cr = rr * (0.3 + 0.16 * r(90 + i * 5 + j));
            add(p.x + Math.cos(th) * p.rx * 0.84, p.y + Math.sin(th) * p.ry * 0.84, cr * 1.1, cr, 0, true, p.depth - 0.01, false);
        }
    }
    // satellites: tiny flat puffs beside / below
    var ns = Math.floor(r(8) * 3.2);
    for (i = 0; i < ns; i++) {
        var side = r(100 + i) > 0.5 ? 1 : -1, srx = Math.max(1.6, mw * (0.035 + 0.05 * r(101 + i)));
        var sx = side * (span * 0.5 + srx * (1.5 + 2 * r(102 + i))), sy = r(103 + i) < 0.4 ? -srx * 0.4 : 1.5 + mw * 0.05 * r(104 + i);
        add(sx, sy, srx, Math.max(1, srx * 0.45), 1, false, 0.1, false);
    }
    // trailing flat puff on one side of the base
    if (r(9) < 0.55) {
        var ts = r(11) > 0.5 ? 1 : -1, trx = mw * (0.13 + 0.07 * r(12));
        add(ts * (span / 2 + trx * 0.45), -trx * 0.22, trx, Math.max(1.2, trx * 0.3), 1, true, 0.2, false);
    }
    P.sort(function (a, b) { return a.depth - b.depth; });
    var x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = 0;
    for (i = 0; i < P.length; i++) {
        var q = P[i];
        x0 = Math.min(x0, q.x - q.rx); x1 = Math.max(x1, q.x + q.rx); y0 = Math.min(y0, q.y - q.ry);
        y1 = Math.max(y1, q.clip ? 0 : q.y + q.ry);
    }
    var ax = Math.ceil(-x0) + 1, ay = Math.ceil(-y0) + 1;
    var w = Math.ceil(x1) + ax + 1, h = ay + Math.ceil(y1) + 1;
    var pp = P.map(function (q) { return { cx: q.x + ax, cy: q.y + ay, rx: q.rx, ry: q.ry, kind: q.kind, clip: q.clip, major: q.major }; });
    return { w: w, h: h, ax: ax, ay: ay, puffs: pp, mw: mw, span: span };
}

function rasterCumulus(M, shp, yTop, pal, lx, g, gl) {
    var w = shp.w, h = shp.h, ay = shp.ay, P = shp.puffs, n = P.length, i, x, o;
    var buf = new Uint8ClampedArray(w * h * 4), b32 = new Uint32Array(buf.buffer);
    var top = ay;
    for (i = 0; i < n; i++) if (P[i].kind !== 1) top = Math.min(top, P[i].cy - P[i].ry);
    var cloudH = Math.max(3, ay - top), small = shp.mw < 18;
    // flat base with rounded ends: past 60 % of the half span the base tucks up (quadratically), so the ends curve
    // into the sides instead of standing as straight walls on a ruler-flat bottom
    var halfS = (shp.span || shp.mw) / 2, clipC = new Int16Array(w), baseCol = new Uint8Array(w);
    for (x = 0; x < w; x++) {
        baseCol[x] = Math.abs(x + 0.5 - shp.ax) <= 0.7 * halfS ? 1 : 0;   // the flat dark band: central 70 % only
        var tq = clamp((Math.abs(x + 0.5 - shp.ax) / halfS - 0.6) / 0.4, 0, 1.4);
        clipC[x] = ay - 1 - (small ? 0 : Math.round(cloudH * 0.18 * tq * tq));
    }
    var own = ownership(P, w, h, clipC);
    var majors = [];
    for (i = 0; i < n; i++) if (P[i].major) majors.push(P[i]);
    var ownM = ownership(majors, w, h, clipC);
    var RC = rowColours(M, pal, yTop, h, 0.6, gl);
    var rb = clamp(Math.round(cloudH * 0.14), 1, 4), B = blurredMask(own, w, h, rb);
    var Lx = lx, Ly = -1, Lz = 0.7, ln = Math.sqrt(Lx * Lx + Ly * Ly + Lz * Lz);
    Lx /= ln; Ly /= ln; Lz /= ln;
    var S = rb * 2.2;
    // thresholds: highlight / body / shade (/ base). Grey clouds: smaller highlight, more shade.
    var T = [0.64 + 0.04 * g, 0.1 + 0.1 * g, -0.25 + 0.15 * g];
    var bandRows = small ? 1 : clamp(Math.round(cloudH * (0.07 + 0.08 * g)), 1, 4);
    var LV = new Int8Array(w * h).fill(-1);
    // hot loop: locals only (no global lookups per pixel)
    var sqrt = Math.sqrt, T0 = T[0], T1 = T[1], T2 = T[2], band1 = ay - 1 - bandRows, band2 = ay - 1 - Math.ceil(bandRows / 2);
    var MX = new Float32Array(majors.length * 4);
    for (i = 0; i < majors.length; i++) { MX[i * 4] = majors[i].cx; MX[i * 4 + 1] = majors[i].cy; MX[i * 4 + 2] = 1 / majors[i].rx; MX[i * 4 + 3] = 1 / majors[i].ry; }
    for (var y = 0; y < h; y++) {
        var hgt = (ay - y) / cloudH;                         // 0 at the base, 1 at the top
        var hterm = 0.35 * (hgt - 0.45) - 0.2 * g * (1 - hgt);
        for (x = 0, o = y * w; x < w; x++, o++) {
            var ow = own[o];
            if (ow < 0) continue;
            var p = P[ow], lvl;
            if (p.kind === 1) lvl = (y + 0.5 < p.cy - p.ry * 0.3) ? 0 : ((y + 0.5 > p.cy + p.ry * 0.3) ? 2 : 1);
            else {
                var gx = (x + 1 < w ? B[o + 1] : 0) - (x > 0 ? B[o - 1] : 0), gy = (y + 1 < h ? B[o + w] : 0) - (y > 0 ? B[o - w] : 0);
                var nx = -gx * S, ny = -gy * S, fd = (nx * Lx + ny * Ly + Lz) / sqrt(nx * nx + ny * ny + 1), mo = ownM[o], ld = fd;
                if (mo >= 0 && !small) {
                    var q4 = mo * 4, ex = (x + 0.5 - MX[q4]) * MX[q4 + 2], ey = (y + 0.5 - MX[q4 + 1]) * MX[q4 + 3], nn = ex * ex + ey * ey;
                    if (nn > 1) { var kk = 1 / sqrt(nn); ex *= kk; ey *= kk; nn = 1; }
                    ld = ex * Lx + ey * Ly + sqrt(1 - nn) * Lz;
                }
                var s = 0.5 * fd + 0.5 * ld + hterm;
                lvl = s > T0 ? 0 : (s > T1 ? 1 : (s > T2 ? 2 : 3));
            }
            // the flat dark base band: under the central 70 % of the base only (the rounded ends shade naturally)
            if (p.clip && p.kind !== 1 && y > band1 && baseCol[x]) { var bl = y > band2 ? 3 : 2; if (lvl < bl) lvl = bl; }
            LV[o] = lvl;
        }
    }
    // clean highlight caps (no checker under level 1), short transitions softened, no comb along long flat edges
    if (!small) ditherEdges(LV, w, h, 3, 4);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { var oo = y * w + x; if (LV[oo] >= 0) b32[oo] = RC[y * 4 + LV[oo]]; }
    return { w: w, h: h, buf: buf };
}

// ------------------------------------------------------------------ cirrus
// Thin fibrous strands: a main strand plus 2–5 parallel strands, gently sloping, tapering ends (checker), some
// with a hook (mares' tail) curling down at one end. Alpha baked: 0.85 core / 0.5 / 0.3 fringes.
function cirrusShape(seed, len) {
    var r = function (k) { return hash(seed, k, 5113); };
    var S = [], ns = 3 + Math.floor(r(1) * 4), slope = (r(2) - 0.5) * 0.12, hookSide = r(3) > 0.5 ? 1 : -1;
    var spacing = 2 + Math.floor(r(4) * 2);
    for (var i = 0; i < ns; i++) {
        var main = i === 0;
        var L = Math.round(len * (main ? 1 : 0.3 + 0.55 * r(10 + i)));
        var off = main ? 0 : Math.round((r(20 + i) - 0.5) * (len - L) * 1.2);
        var dy = main ? 0 : (i % 2 ? 1 : -1) * spacing * Math.ceil(i / 2) + Math.round((r(30 + i) - 0.5) * 2);
        S.push({ x0: off - Math.round(L / 2), len: L, y: dy, curve: (r(40 + i) - 0.5) * 6, hook: r(50 + i) < (main ? 0.7 : 0.3) ? Math.round(3 + r(60 + i) * 5) : 0,
                 thick: main && len > 60 ? 2 : 1, a: main ? 0.95 : 0.6 + 0.25 * r(70 + i),
                 // fibres: a slow vertical meander (±1 px over 12–25 px), thicker cores in places, own slope
                 mp: 12 + 13 * r(80 + i), ms: (seed * 7 + i * 131) | 0, sl: (r(90 + i) - 0.5) * 0.03 });
    }
    // bounds
    var x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (i = 0; i < S.length; i++) {
        var s = S[i], ex = Math.abs((slope + s.sl) * len) + Math.abs(s.curve) + 2;
        x0 = Math.min(x0, s.x0 - 2); x1 = Math.max(x1, s.x0 + s.len + 2);
        y0 = Math.min(y0, s.y - ex - 1); y1 = Math.max(y1, s.y + ex + s.hook + s.thick + 1);
    }
    var ax = -x0, ay = Math.ceil(-y0);
    return { w: x1 - x0 + 1, h: Math.ceil(y1) + ay + 1, ax: ax, ay: ay, strands: S, slope: slope, hookSide: hookSide, len: len };
}
function rasterCirrus(M, shp, yTop, pal) {
    var w = shp.w, h = shp.h, buf = new Uint8ClampedArray(w * h * 4);
    var hi = pal[0], lo = pal[1];
    var put = function (x, y, a, c) {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        var o = (y * w + x) * 4;
        if (buf[o + 3] >= a * 255) return;
        buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2]; buf[o + 3] = Math.round(a * 255);
    };
    var S = shp.strands;
    for (var i = 0; i < S.length; i++) {
        var s = S[i];
        for (var t = 0; t <= s.len; t++) {
            var u = t / Math.max(1, s.len), x = shp.ax + s.x0 + t;
            var yy = shp.ay + s.y + (shp.slope + (s.sl || 0)) * (t - s.len / 2) + s.curve * (4 * u * (1 - u) - 0.5);
            if (s.mp) yy += Math.round((vn1(s.ms, t / s.mp) - 0.5) * 2.6);
            var y = Math.round(yy);
            var taper = Math.min(u, 1 - u) * 2;                // 0 at the ends, 1 in the middle
            var a = s.a * clamp(taper * 2.2, 0, 1);
            if (a <= 0.05) continue;
            if (taper < 0.3 && ((x + y) & 1)) continue;        // checker taper
            var c = a > 0.7 ? hi : lo;
            put(x, y, a, c);
            if ((s.thick > 1 || (s.mp && vn1(s.ms + 1, t / (s.mp * 0.7)) > 0.66)) && taper > 0.35) put(x, y + 1, a * 0.6, lo);
            else if (taper > 0.5 && ((x + y) & 3) === 0) put(x, y + 1, a * 0.35, lo);   // faint fibres
        }
        if (s.hook) {                                        // mares' tail: curl down at the downwind end
            var ex = shp.ax + s.x0 + (shp.hookSide > 0 ? s.len : 0), ey = Math.round(shp.ay + s.y + (shp.slope + (s.sl || 0)) * (shp.hookSide > 0 ? s.len / 2 : -s.len / 2) - 0.5 * s.curve);
            for (var k = 1; k <= s.hook; k++) {
                var hx = ex - shp.hookSide * Math.round(k * k * 0.25), hy = ey + k;
                var ha = s.a * 0.7 * (1 - k / (s.hook + 1));
                if (k > s.hook / 2 && ((hx + hy) & 1)) continue;
                put(hx, hy, ha, lo);
            }
        }
    }
    return { w: w, h: h, buf: buf };
}

// ------------------------------------------------------------------ cumulonimbus
// Built in sprite pixels (y down): base row ay, base centre ax. A broad tower of big billows widening a little
// upward, a THICK wedge-shaped anvil with a flat top spreading mostly downwind (ad = drift direction) and thinning
// toward its tips (frayed, translucent downwind), a low overshooting dome over the tower, a flat dark base.
// Shaded from the silhouette like the cumulus, plus a vertical gradient (dark base, lit upper flank).
function cbShape(seed, id, lateral) {
    var r = function (k) { return hash(seed, k, 7331); };
    var bw = id.baseW / 2, TH = id.towerH, AW = id.anvilW, ad = lateral < 0 ? -1 : 1;
    var P = [], i, j;
    var add = function (x, y, rx, ry, kind, major) { P.push({ x: x, y: y, rx: rx, ry: ry, kind: kind, clip: true, major: !!major }); };
    var AT = Math.round(TH * (0.24 + 0.06 * r(1)));       // anvil thickness over the tower
    var lean = 0.05 * ad + (r(2) - 0.5) * 0.06;            // the tower leans a little downwind
    var towerTop = TH - AT * 0.55;                          // billows reach into the anvil
    // tower: rows of 2–3 big overlapping billows (majors) from the base up, widening upward
    // tower: 3–5 stacked cumulus "storeys" (the cumulus shapes), widening upward; upper storeys are painted first
    // (behind), so every lower storey's lit domes stand out against the shaded underside of the one above
    // near-columnar and broad at the base (a wide, flat, dark rain-free base), not a mushroom on a narrow plinth
    var hwAt = function (f) { return bw * (1.25 - 0.15 * f); };
    var K = clamp(Math.round(towerTop / (bw * 0.42)), 4, 7);
    for (var st = K - 1; st >= 0; st--) {
        var fS = st / (K - 1), ybS = -towerTop * fS * 0.9 + (st ? bw * 0.25 : 0), mwS = 2.2 * hwAt(fS) * (0.9 + 0.16 * r(10 + st));
        var cs = cumulusShape((seed * 31 + st * 977) | 0, mwS), xS = lean * (-ybS) + (r(20 + st) - 0.5) * bw * 0.15;
        ybS = Math.max(ybS, -TH + AT * 0.4 + cs.ay);         // storey tops stay inside the anvil (the dome overshoots)
        for (i = 0; i < cs.puffs.length; i++) {
            var q = cs.puffs[i];
            if (q.kind === 1) continue;                          // no satellites / tails on a tower
            add(q.cx - cs.ax + xS, q.cy - cs.ay + ybS, q.rx, q.ry, 0, q.major);
        }
    }
    // anvil columns in the anvil frame (fx > 0 downwind)
    var xt = lean * towerTop;
    var hwT = bw * 1.45, ext0 = hwT + AW * (0.1 + 0.06 * r(4)), ext1 = AW - ext0 + hwT;
    var cols = [];
    for (var fx = -Math.ceil(ext0); fx <= Math.ceil(ext1); fx++) {
        var ext = fx < 0 ? ext0 : ext1, pr = clamp(1 - Math.abs(fx) / ext, 0, 1);
        if (pr <= 0) continue;
        var core = clamp(1 - Math.max(0, Math.abs(fx) - hwT) / (ext - hwT), 0, 1);   // 1 over the tower
        var nz = (vn1(seed + 5, fx / 9) - 0.5) * 3 + (vn1(seed + 6, fx / 4) - 0.5) * 1.5;
        var prof = fx < 0 ? Math.sqrt(Math.max(0, 1 - (1 - core) * (1 - core))) : 0.22 + 0.78 * Math.pow(core, 1.8);
        var thk = AT * prof + nz * (0.4 + 0.6 * core);
        var topY = -TH + (fx < 0 ? (1 - prof) * AT * 0.45 : (1 - Math.pow(pr, 0.35)) * AT * 0.2) + (vn1(seed + 7, fx / 13) - 0.5) * 1.6;
        if (thk < 1.5) continue;
        cols.push({ fx: fx, top: topY, bot: topY + Math.max(2, thk), pr: pr });
    }
    // overshooting dome
    var od = bw * (0.38 + 0.15 * r(5));
    var dome = { x: xt + ad * bw * 0.1, y: -TH + od * 0.15, rx: od, ry: od * 0.38 };
    // downwind fray: thin detached streaks past the anvil tip
    var fr = [];
    for (i = 0; i < 2 + Math.floor(r(6) * 2); i++) {
        var fl = AW * (0.04 + 0.04 * r(80 + i)), fs = ext1 + 2 + i * fl * 0.6 + r(81 + i) * 4;
        fr.push({ fx0: fs, fx1: fs + fl, y: -TH + 2 + i * 3 + Math.round(r(82 + i) * 2), th: i === 0 ? 2 : 1 });
    }
    var x0 = 1e9, x1 = -1e9, y0 = -TH - od * 0.3;
    for (i = 0; i < P.length; i++) { x0 = Math.min(x0, P[i].x - P[i].rx); x1 = Math.max(x1, P[i].x + P[i].rx); y0 = Math.min(y0, P[i].y - P[i].ry); }
    var ea = xt - ad * ext0, eb = xt + ad * (ext1 + AW * 0.22);
    x0 = Math.min(x0, ea, eb, dome.x - dome.rx); x1 = Math.max(x1, ea, eb, dome.x + dome.rx);
    for (j = 0; j < cols.length; j++) y0 = Math.min(y0, cols[j].top);
    var ax = Math.ceil(-x0) + 2, ay = Math.ceil(-y0) + 2;
    var w = Math.ceil(x1) + ax + 2, h = ay + 1;
    return { w: w, h: h, ax: ax, ay: ay, bw: Math.round(bw), ad: ad, xt: xt, AT: AT, TH: TH,
             puffs: P.map(function (q) { return { cx: q.x + ax, cy: q.y + ay, rx: q.rx, ry: q.ry, kind: q.kind, clip: true, major: q.major }; }),
             dome: { cx: dome.x + ax, cy: dome.y + ay, rx: dome.rx, ry: dome.ry }, cols: cols, fray: fr };
}
function vn1(seed, x) {                                  // 1-D value noise
    var i = Math.floor(x), f = x - i, a = hash(i, 17, seed), b = hash(i + 1, 17, seed);
    f = f * f * (3 - 2 * f);
    return a + (b - a) * f;
}

function rasterCb(M, shp, yTop, pal, lx, gl) {
    var w = shp.w, h = shp.h, ay = shp.ay, ax = shp.ax, ad = shp.ad, TH = shp.TH;
    var buf = new Uint8ClampedArray(w * h * 4), b32 = new Uint32Array(buf.buffer);
    var P = shp.puffs, n = P.length, i, x, y, o;
    var own = ownership(P, w, h, ay - 1);                  // tower (≥ 0)
    var majors = [];
    for (i = 0; i < n; i++) if (P[i].major) majors.push(P[i]);
    var ownM = ownership(majors, w, h, ay - 1);
    // anvil mask per column; marked as owner n (in front of the tower)
    var aTop = new Int16Array(w).fill(-1), aBot = new Int16Array(w).fill(-1), aPr = new Float32Array(w);
    var xt = shp.xt + ax, cols = shp.cols;
    for (var j = 0; j < cols.length; j++) {
        var c = cols[j], X = Math.round(xt + ad * c.fx);
        if (X < 0 || X >= w) continue;
        var t0 = Math.max(0, Math.round(c.top + ay)), b0 = Math.min(h - 1, Math.round(c.bot + ay));
        if (aTop[X] < 0 || t0 < aTop[X]) aTop[X] = t0;
        if (b0 > aBot[X]) aBot[X] = b0;
        aPr[X] = Math.max(aPr[X], c.pr);
    }
    for (x = 0; x < w; x++) if (aTop[x] >= 0) for (y = aTop[x]; y <= aBot[x]; y++) own[y * w + x] = n;
    var D = shp.dome, sp = [0, 0];
    for (y = Math.max(0, Math.floor(D.cy - D.ry)); y <= Math.min(h - 1, Math.floor(D.cy)); y++) {
        spanOf(D.cx, D.cy, D.rx, D.ry, y, sp);
        for (x = Math.max(0, sp[0]); x <= Math.min(w - 1, sp[1]); x++) own[y * w + x] = n + 1;
    }
    var RC = rowColours(M, pal, yTop, h, 0.4, gl);
    var rb = clamp(Math.round(TH * 0.03), 2, 4), B = blurredMask(own, w, h, rb), S = rb * 2.4;
    var sl = lx > 0.05 ? 1 : -1, side = Math.max(0.6, Math.abs(lx));
    var Lx = sl * side, Ly = -0.9, Lz = 0.55, ln = Math.sqrt(Lx * Lx + Ly * Ly + Lz * Lz);
    Lx /= ln; Ly /= ln; Lz /= ln;
    var T = [0.72, 0.4, 0.05, -0.3];                       // lit / light / mid / dark / base
    var band = Math.max(2, Math.round(TH * 0.03));
    var LV = new Int8Array(w * h).fill(-1);
    // hot loop: locals only (no global lookups per pixel; V4 and node's vm both pay for them)
    var sqrt = Math.sqrt, T0 = T[0], T1 = T[1], T2 = T[2], T3 = T[3], tAT = Math.max(1, TH - shp.AT), ibw = 1 / (shp.bw * 1.2);
    var MX = new Float32Array(majors.length * 4);
    for (i = 0; i < majors.length; i++) { MX[i * 4] = majors[i].cx; MX[i * 4 + 1] = majors[i].cy; MX[i * 4 + 2] = 1 / majors[i].rx; MX[i * 4 + 3] = 1 / majors[i].ry; }
    for (y = 0; y < h; y++) {
        var hgt = (ay - y) / TH;                             // 0 base … 1 anvil top
        var axisX = ax + shp.xt * (hgt * TH / tAT < 1 ? hgt * TH / tAT : 1), baseRow = y >= ay - band, darkRow = y >= ay - 3 * band;
        for (x = 0, o = y * w; x < w; x++, o++) {
            var ow = own[o];
            if (ow < 0) continue;
            var gx = (x + 1 < w ? B[o + 1] : 0) - (x > 0 ? B[o - 1] : 0), gy = (y + 1 < h ? B[o + w] : 0) - (y > 0 ? B[o - w] : 0);
            var nx = -gx * S, ny = -gy * S, d = (nx * Lx + ny * Ly + Lz) / sqrt(nx * nx + ny * ny + 1), lvl, s;
            if (ow >= n) {                                     // anvil / dome
                var pr = aPr[x], at = aTop[x], fy = at >= 0 ? (y - at) / (aBot[x] - at > 1 ? aBot[x] - at : 1) : 0;
                if (ow === n && pr < 0.1 && ((x + y) & 1)) continue;   // translucent downwind / upwind tips
                s = d + 0.25 - 0.55 * fy * fy;
                lvl = s > T0 ? 0 : (s > T1 ? 1 : (s > T2 ? 2 : 3));
            } else {
                var fl = (x + 0.5 - axisX) * ibw; fl = (fl < -1 ? -1 : (fl > 1 ? 1 : fl)) * sl;
                var mo2 = ownM[o], ld2 = d;
                if (mo2 >= 0) {
                    var q4 = mo2 * 4, ex = (x + 0.5 - MX[q4]) * MX[q4 + 2], ey = (y + 0.5 - MX[q4 + 1]) * MX[q4 + 3], nn = ex * ex + ey * ey;
                    if (nn > 1) { var kk = 1 / sqrt(nn); ex *= kk; ey *= kk; nn = 1; }
                    ld2 = ex * Lx + ey * Ly + sqrt(1 - nn) * Lz;
                }
                // the silhouette normal dominates (rim light on the lit side); the per-lobe ellipse term stays faint so the
                // storeys do not turn into oval faceted pebbles
                s = 0.62 * d + 0.28 * ld2 + 0.25 * fl + 0.45 * (hgt - 0.5);
                var ab = aBot[x];                                // the anvil shades the upper tower under it
                if (ab >= 0 && y > ab && y <= ab + 8) s -= 0.3 * (1 - (y - ab) / 9);
                lvl = s > T0 ? 0 : (s > T1 ? 1 : (s > T2 ? 2 : (s > T3 ? 3 : 4)));
                if (baseRow) lvl = 4;
                else if (darkRow && lvl < 3) lvl = 3;
            }
            LV[o] = lvl;
        }
    }
    ditherEdges(LV, w, h, 2, 4);
    for (y = 0, o = 0; y < h; y++) for (x = 0; x < w; x++, o++) if (LV[o] >= 0) b32[o] = RC[y * 5 + LV[o]];
    // downwind fray streaks
    for (i = 0; i < shp.fray.length; i++) {
        var fs = shp.fray[i];
        for (var f2 = fs.fx0; f2 <= fs.fx1; f2++) {
            x = Math.round(xt + ad * f2);
            var u = (f2 - fs.fx0) / Math.max(1, fs.fx1 - fs.fx0);
            for (var k = 0; k < fs.th; k++) {
                y = Math.round(fs.y + ay + u * 1.5) + k;
                if (x < 0 || x >= w || y < 0 || y >= h) continue;
                if ((u > 0.6 || u < 0.15) && ((x + y) & 1)) continue;
                b32[y * w + x] = RC[y * 5 + (k ? 2 : 1)];
            }
        }
    }
    return { w: w, h: h, buf: buf };
}

// ------------------------------------------------------------------ nimbostratus deck
// Density fields (cached per size + seed): texture t (rolls + fbm, 0..1) and coverage field c (big blobs, 0..1)
// with a sorted sample for the coverage quantile. Periodic in x with period w (w multiple of 32 ≥ W).
var _deckF = {}, _deckN = 0;
// one octave of value noise sampled on rows [y0, y1) of the strip: cell cx px (period w in x: w multiple of cx), rows
// mapped to a continuous Y (cell cy). Lattice values are precomputed (a few thousand hashes), the rest is lookups.
function octave(seed, w, h, Yrow, cx, cy, out, wgt, y0, y1) {
    var px = Math.round(w / cx), y, x, i;
    var ymin = 1e9, ymax = -1e9;
    for (y = y0; y < y1; y++) { if (Yrow[y] < ymin) ymin = Yrow[y]; if (Yrow[y] > ymax) ymax = Yrow[y]; }
    var iy0 = Math.floor(ymin / cy), ny = Math.floor(ymax / cy) - iy0 + 2;
    var lat = new Float32Array(px * ny);
    for (var j = 0; j < ny; j++) for (i = 0; i < px; i++) lat[j * px + i] = hash(i, iy0 + j, seed);
    var X0 = new Int32Array(w), X1 = new Int32Array(w), FX = new Float32Array(w);
    for (x = 0; x < w; x++) {
        var gx = x / cx, ix = Math.floor(gx), f = gx - ix;
        X0[x] = ((ix % px) + px) % px; X1[x] = (X0[x] + 1) % px; FX[x] = f * f * (3 - 2 * f);
    }
    for (y = y0; y < y1; y++) {
        var gy = Yrow[y] / cy, iy = Math.floor(gy), fy = gy - iy;
        fy = fy * fy * (3 - 2 * fy);
        var r0 = (iy - iy0) * px, r1 = r0 + px, o = y * w;
        for (x = 0; x < w; x++, o++) {
            var a = lat[r0 + X0[x]], b = lat[r0 + X1[x]], c = lat[r1 + X0[x]], d = lat[r1 + X1[x]], fx = FX[x];
            var top = a + (b - a) * fx, bot = c + (d - c) * fx;
            out[o] += wgt * (top + (bot - top) * fy);
        }
    }
}
// Deck fields (cached per size + seed): T texture (soft rolls + patches), its quantized level map with the 1-px
// checker transitions (LV), C coverage field (big blobs) with a sorted sample for the coverage quantile.
// Built in bands of DECK_BAND rows (deckFieldStep): the cold build is ~1 s in Qt's V4 in one go, so the scene runs one
// band per event-loop slice (Scene stage 3) instead of freezing plasmashell. deckField() builds it all at once.
var DECK_BAND = 24;
var DECK_ROLL = 17, DECK_K4 = 1.0;
function deckJob(w, hY, seed) {
    var n = w * hY, J = { w: w, hY: hY, seed: seed, y: 0, T: new Float32Array(n), C: new Float32Array(n), R: new Float32Array(n),
        LV0: new Int8Array(n), LV: new Int8Array(n), smp: [], Yd: new Float32Array(hY), Yd4: new Float32Array(hY), Yl: new Float32Array(hY) };
    // no perspective: linear row coordinates, the same scale at every height. Periods in rows:
    // roll sine DECK_ROLL, roll texture cells 9 / DECK_K4, roll phase warp 22 / DECK_K4
    for (var y = 0; y < hY; y++) { J.Yd[y] = y * 2.2 / DECK_ROLL; J.Yd4[y] = y * DECK_K4; J.Yl[y] = y; }
    return J;
}
// one band; true when the field is complete
function deckBand(J) {
    var w = J.w, hY = J.hY, seed = J.seed, y0 = J.y, y1 = Math.min(hY, y0 + DECK_BAND), T = J.T, C = J.C, R = J.R, y, x, o;
    octave(seed + 1, w, hY, J.Yd4, 64, 22, R, 1, y0, y1);         // roll phase warp
    octave(seed + 3, w, hY, J.Yl, 64, 40, T, 0.4, y0, y1);         // patches
    octave(seed + 2, w, hY, J.Yd4, 32, 9, T, 0.3, y0, y1);         // roll texture
    var sin = Math.sin, PI2 = Math.PI * 2;
    for (y = y0; y < y1; y++) {
        var yd = J.Yd[y] / 2.2;
        for (x = 0, o = y * w; x < w; x++, o++) T[o] += 0.3 * (0.5 + 0.5 * sin((yd + 0.9 * R[o]) * PI2));
    }
    octave(seed + 4, w, hY, J.Yl, 128, 70, C, 0.5, y0, y1);
    octave(seed + 5, w, hY, J.Yl, 64, 34, C, 0.3, y0, y1);
    octave(seed + 6, w, hY, J.Yl, 32, 16, C, 0.2, y0, y1);
    var TH0 = 0.66, TH1 = 0.42, TH2 = 0.27, LV0 = J.LV0, LV = J.LV;
    for (o = y0 * w; o < y1 * w; o++) { var t = T[o]; LV0[o] = LV[o] = t > TH0 ? 0 : (t > TH1 ? 1 : (t > TH2 ? 2 : 3)); }
    // checker transitions on the side edges of the level patches only (left neighbour lighter): a checker on the
    // horizontal boundaries turns every long, flat roll edge into a 1-px comb row
    for (y = y0; y < y1; y++) for (x = 1; x < w; x++) {
        o = y * w + x;
        var v = LV0[o];
        if (v <= 0 || ((x + y) & 1)) continue;
        var le = LV0[o - 1];
        if (le >= 0 && le < v && ((x >> 1) + y) & 1) LV[o] = le;
    }
    for (var i = Math.ceil(y0 * w / 37) * 37; i < y1 * w; i += 37) J.smp.push(C[i]);
    J.y = y1;
    return y1 >= hY;
}
// Advances the deck field of minute M by one band (cheap no-op once cached or without a deck): true when ready.
// Jobs in progress are kept per key (bounded): two screens of different sizes build their fields side by side.
var _deckJobs = {}, _deckJobN = 0;
function deckFieldStep(M) {
    if (!M || !(M.lv.deck > 0)) return true;
    var w = Math.ceil(M.W / 128) * 128, hY = M.hY, key = w + 'x' + hY + ':' + M.seed;
    if (_deckF[key]) return true;
    var J = _deckJobs[key];
    if (!J) {
        if (_deckJobN >= 4) { _deckJobs = {}; _deckJobN = 0; }
        J = _deckJobs[key] = deckJob(w, hY, M.seed); _deckJobN++;
    }
    if (!deckBand(J)) return false;
    deckFinish(J, key);
    delete _deckJobs[key]; _deckJobN--;
    return true;
}
function deckFinish(J, key) {
    J.smp.sort(function (a, b) { return a - b; });
    if (_deckN > 6) { _deckF = {}; _deckN = 0; }
    var F = { LV: J.LV, C: J.C, smp: J.smp };
    _deckF[key] = F; _deckN++;
    return F;
}
function deckField(w, hY, seed) {
    var key = w + 'x' + hY + ':' + seed, F = _deckF[key];
    if (F) return F;
    var J = deckJob(w, hY, seed);
    while (!deckBand(J)) { /* all bands */ }
    return deckFinish(J, key);
}
// one deck row colour from the background row colour c (as deckInfo, before the 4-level quantization)
function deckRowColour(c, nw, body) {
    var l = lum(c), keepHue = 0.22 * (1 - nw);
    var gc = [lerp(l * 0.96, c[0], keepHue), lerp(l * 0.99, c[1], keepHue), lerp(l * 1.06, c[2], keepHue)];
    if (nw > 0) gc = nightize(gc, nw, 0.85);
    gc = lerpC(gc, greyOf(body, 0.92, 0.7), 0.5);
    // at night the deck stays close to the dark sky behind it (≤ 1.3 × its luminance), not a medium grey
    if (nw > 0) {
        var lg = lum(gc), lim = 1.3 * Math.max(22, l);
        if (lg > lim) { var kk = lerp(1, lim / lg, nw); gc = [gc[0] * kk, gc[1] * kk, gc[2] * kk]; }
        // neutral grey-blue at night: the night keyframes' sky has a green cast that tinted the deck
        var ln = lum(gc);
        gc = lerpC(gc, [ln * 0.95, ln * 0.97, ln * 1.12], nw);
    }
    return gc;
}
// mean luminance of the deck body (level 1 of the raster, rain / storm darkening included) over the sky rows
function deckBodyLum(sky, hY, body, nw, precip, storm) {
    var s = 0, n = 0, dkq = Math.round((0.25 * precip + 0.3 * storm) * 20), dk = 1 - dkq / 20 * 0.45;
    for (var y = 0; y < hY; y += 4) {
        var e = (hY - y) / hY;
        s += lum(deckRowColour([sky[y * 3], sky[y * 3 + 1], sky[y * 3 + 2]], nw, body)) * dk * (1 + 0.12 * (1 - e)) * (0.9 + 0.1 * e); n++;
    }
    return n ? s / n : 128;
}
function deckInfo(M) {
    var cov = M.lv.deck;
    if (!(cov > 0)) return null;
    var w = Math.ceil(M.W / 128) * 128, hY = M.hY;
    var cq = DECK_Q;                                       // always the full deck (no holes); cov is its opacity
    var dkq = Math.round((0.25 * M.precip + 0.3 * M.lv.storm) * 20);
    // row colours from the background rows (overcast brightness follows the daylight), greyed; quantized for the key
    // one colour per row from the background rows smoothed over ±16 rows (the paintings' sky has steps that became
    // visible bands on the deck, mostly at night), not quantized (a /4 quantization showed as bands on dark skies);
    // the cache key samples the quantized colours every 8 rows
    var rows = [], key = [], body = M.deckBody || M.pal[PAL_CU + 1], R16 = 16;
    for (var y = 0; y < hY; y++) {
        var a0 = 0, a1 = 0, a2 = 0, n = 0;
        for (var yy = Math.max(0, y - R16); yy <= Math.min(hY - 1, y + R16); yy++) { a0 += M.sky[yy * 3]; a1 += M.sky[yy * 3 + 1]; a2 += M.sky[yy * 3 + 2]; n++; }
        var c = deckRowColour([a0 / n, a1 / n, a2 / n], M.nw, body);
        rows.push(c);
        if ((y & 7) === 0) key.push(qc(c).join('.'));
    }
    return { w: w, hY: hY, cq: cq, dkq: dkq, rows: rows, key: w + '|' + cq + '|' + dkq + '|' + key.join(','),
             opacity: cov >= 0.999 ? 1 : cov };
}
function deck(M) {
    if (!M) return null;
    var di = deckInfo(M);
    if (!di) return null;
    if (M._deck && M._deck.key === di.key) return M._deck;
    var w = di.w, hY = di.hY, F = deckField(w, hY, M.seed);
    var buf = new Uint8ClampedArray(w * hY * 4), b32 = new Uint32Array(buf.buffer);
    var thr = -1;
    if (di.cq < DECK_Q) thr = F.smp[clamp(Math.floor((1 - di.cq / DECK_Q) * F.smp.length), 0, F.smp.length - 1)];
    var dk = 1 - di.dkq / 20 * 0.45;                      // rain / storm darken the deck
    var LVc = [1.06, 1.0, 0.93, 0.86];                    // light / body / dark / roll underside (low contrast)
    var RC = new Uint32Array(hY * 4), y, x, o;
    for (y = 0; y < hY; y++) {
        var rq = di.rows[Math.min(di.rows.length - 1, y)];
        var e = (hY - y) / hY, lift = 1 + 0.12 * (1 - e);   // lighter toward the horizon
        for (var k = 0; k < 4; k++) {
            var f = LVc[k] * dk * lift * (0.9 + 0.1 * e);
            RC[y * 4 + k] = pack(rq[0] * f, rq[1] * f, rq[2] * f, 255);
        }
    }
    var LV = F.LV, Cf = F.C;
    for (y = 0; y < hY; y++) {
        var rb = y * 4;
        for (x = 0, o = y * w; x < w; x++, o++) {
            if (thr >= 0) {
                var cv = Cf[o] - thr;
                if (cv < 0 || (cv < 0.012 && ((x + y) & 1))) continue;   // holes, 1-px checker edge
            }
            b32[o] = RC[rb + LV[o]];
        }
    }
    M._deck = { w: w, h: hY, buf: buf, y0: 0, opacity: di.opacity, key: di.key };
    return M._deck;
}
function deckX(M, driftPx) {
    var di = M && M._deckW ? M._deckW : (M ? Math.ceil(M.W / 128) * 128 : 1);
    var off = Math.floor(fmod(FAM_SPEED.d * num(driftPx, 0), di));
    return off === 0 ? 0 : off - di;
}

// ------------------------------------------------------------------ composite (node previews, animations off)
function blit(out, W, hY, sp, X0, Y0, op) {
    var buf = sp.buf, w = sp.w, h = sp.h;
    for (var y = 0; y < h; y++) {
        var Y = Y0 + y;
        if (Y < 0 || Y >= hY) continue;
        for (var x = 0; x < w; x++) {
            var X = X0 + x;
            if (X < 0 || X >= W) continue;
            var s = (y * w + x) * 4, a = buf[s + 3];
            if (!a) continue;
            var t = a / 255 * op, o = (Y * W + X) * 4;
            if (t >= 0.999) { out[o] = buf[s]; out[o + 1] = buf[s + 1]; out[o + 2] = buf[s + 2]; }
            else {
                out[o] += (buf[s] - out[o]) * t; out[o + 1] += (buf[s + 1] - out[o + 1]) * t; out[o + 2] += (buf[s + 2] - out[o + 2]) * t;
            }
            out[o + 3] = 255;
        }
    }
}
function composite(M, driftPx, out) {
    var L = list(M, driftPx), W = M.W, hY = M.hY, dk = deck(M), cache = {}, deckDone = false;
    for (var n = 0; n <= L.length; n++) {
        var it = L[n];
        if (dk && !deckDone && (!it || it.z >= Z.d)) {
            var dx = deckX(M, driftPx);
            blit(out, W, hY, dk, dx, dk.y0, dk.opacity);
            blit(out, W, hY, dk, dx + dk.w, dk.y0, dk.opacity);
            deckDone = true;
        }
        if (!it) break;
        var sp = cache[it.key] || (cache[it.key] = sprite(M, it.id, it.key));
        blit(out, W, hY, sp, it.x, it.y, it.opacity);
    }
    return L;
}

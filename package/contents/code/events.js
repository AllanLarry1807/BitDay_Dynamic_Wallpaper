.pragma library
// BitDay — events.js : rainbow, aurora (borealis / australis), meteors. Pure, deterministic,
// no imports (the small astronomy needed — sun ecliptic longitude, GMST, equatorial → horizontal —
// is duplicated here), no module state except immutable lookup tables: every result is a function of its inputs.
// All angles in degrees unless noted. Azimuth from north, clockwise.
// The weather vector carries the continuous `sky` level (0 … 4 = slider levels 1 … 5) instead of
// cover families — rainbow only in the level 3–4 window, aurora and sporadic meteors need a (nearly) clear sky;
// the strong aurora is painted as soft ray curtains (auroraSprites); the weak glow band and the sprite API
// (≤ 4 sprites {id, x, y, w, h, buf, drift, shimmer}) are unchanged.

var DEG = Math.PI / 180;
var RAD = 180 / Math.PI;
var EARTH_R_KM = 6371;

// ------------------------------------------------------------------ constants (tunable)
var AURORA_WINTER_ONLY = false;          // user decision: aurora in every season
var METEOR_VISUAL = 1.5;                 // on-screen meteors per hour = rate × this
var METEOR_SLOT = 0.5;                   // s
var METEOR_LOOKBACK = 4;                 // slots scanned backwards (start ≤ 0.5 s into a slot, ≤ 1.2 s long)
var METEOR_SCAN = 240;                   // slots scanned forward by nextMeteorStart (120 s)
var SHOWER_FLOOR_ZHR = 2;                // minimum ZHR inside a shower's active window
var SPORADIC_RATE = 3;                   // on-screen / h on clear dark summer nights

// Shower table. lmax and the active window are J2000 solar longitudes (IMO convention).
var SHOWERS = [
    { id: 'QUA', name: 'Quadrantids', from: 276.4, to: 291.7, lmax: 283.15, zhr: 110, bRise: 2.5, bFall: 2.5, ra: 230, dec: 49, speed: 0.9 },
    { id: 'PER', name: 'Perseids', from: 114.6, to: 151.0, lmax: 140.0, zhr: 100, bRise: 0.20, bFall: 0.40, ra: 48, dec: 58, speed: 1.15 },
    { id: 'GEM', name: 'Geminids', from: 252.0, to: 268.2, lmax: 262.2, zhr: 150, bRise: 0.39, bFall: 0.81, ra: 112, dec: 33, speed: 0.8 }
];

// Rainbow geometry (deg). The spec's band widths (0.3° primary, 0.53° secondary) are kept where the
// screen resolution allows it; on coarse screens every colour band is widened to ≥ 1 internal pixel.
var BOW1_IN = 40.6, BOW1_OUT = 42.4, BOW2_IN = 50.3, BOW2_OUT = 53.5;
var BOW_COLS = [[255, 60, 60], [255, 156, 40], [255, 245, 90], [84, 230, 84], [64, 124, 255], [150, 82, 230]]; // red … violet
var BOW_WT = [1.0, 0.95, 1.0, 0.85, 0.8, 0.65];
var BOW_ALPHA = 0.55;

// Aurora glow-band palettes: [r, g, b] by intensity level 1..4 (index 0..3); alphas in AUR_A8.
var AUR_GREEN = [[40, 150, 110], [60, 205, 130], [110, 245, 160], [200, 255, 215]];
var AUR_RED = [[110, 40, 110], [160, 50, 120], [214, 72, 140], [245, 130, 175]];

// Sky windows on the continuous sky value (0 = level 1 "Ciel clair" … 4 = level 5 "Couvert").
var RAINBOW_SKY = [1.5, 2.0, 3.0, 3.5];  // rainbow: fades in over 1.5–2, full at levels 3–4, fades out over 3–3.5
var AURORA_SKY = [0.5, 1.5];             // aurora: full up to 0.5, half at level 2 (a few cirrus), gone from 1.5
var SPORADIC_SKY = [0.33, 0.5];          // sporadic meteors: clear sky only (full ≤ 0.33, none from 0.5)

// ------------------------------------------------------------------ small helpers
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function smoothstep(a, b, x) { var t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function lerp(a, b, t) { return a + (b - a) * t; }
function norm360(x) { x = x % 360; if (x < 0) x += 360; return x >= 360 ? 0 : x; }
function norm180(x) { x = norm360(x); return x > 180 ? x - 360 : x; }
function toInt(v) { v = Math.round(v); return (v % 4294967296) | 0; }   // safe for |v| up to 2^53
// integer hash of up to 4 numbers → [0, 1)
function hash(a, b, c, d) {
    var h = 0x2545F491;
    h = Math.imul(h ^ toInt(a), 0x9E3779B1); h ^= h >>> 15;
    h = Math.imul(h ^ toInt(b || 0), 0x85EBCA77); h ^= h >>> 13;
    h = Math.imul(h ^ toInt(c || 0), 0xC2B2AE3D); h ^= h >>> 16;
    h = Math.imul(h ^ toInt(d || 0), 0x27D4EB2F); h ^= h >>> 15;
    h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12;
    return (h >>> 0) / 4294967296;
}
// the same hash for int32 arguments (no rounding: identical results, ~3× cheaper — used by the per-column noise)
function hashI(a, b, c, d) {
    var h = 0x2545F491;
    h = Math.imul(h ^ a, 0x9E3779B1); h ^= h >>> 15;
    h = Math.imul(h ^ b, 0x85EBCA77); h ^= h >>> 13;
    h = Math.imul(h ^ c, 0xC2B2AE3D); h ^= h >>> 16;
    h = Math.imul(h ^ d, 0x27D4EB2F); h ^= h >>> 15;
    h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12;
    return (h >>> 0) / 4294967296;
}
function vnoise(x, s1, s2) {                       // smooth 1-D value noise in [0, 1)
    var i = Math.floor(x), f = x - i;
    f = f * f * (3 - 2 * f);
    s1 = s1 | 0; s2 = s2 | 0;
    var a = hashI(i | 0, s1, s2, 11), b = hashI((i + 1) | 0, s1, s2, 11);
    return a + (b - a) * f;
}
// 1-D value noise that morphs in place over time (cross-fade between two noise fields every `period`
// seconds) — it never translates, so a sprite moved by its drift stays consistent with the next repaint
function mnoise(x, t, period, s1, s2) {
    var k = Math.floor(t / period), f = t / period - k;
    f = f * f * (3 - 2 * f);
    var a = vnoise(x, s1, s2 * 7919 + k), b = vnoise(x, s1, s2 * 7919 + k + 1);
    return a + (b - a) * f;
}
function msOf(date) { return typeof date === 'number' ? date : date.getTime(); }

// ------------------------------------------------------------------ geometry
function layout(W, H) {
    var horizonY = H - 58;
    return { W: W, H: H, horizonY: horizonY, skyH: horizonY, yScale: Math.max(40, horizonY - 20), xScale: W * 0.0036 };
}
function toScreen(L, alt, az, facingSouth) {
    var d = norm180(facingSouth ? az - 180 : az);
    return { x: L.W / 2 + d * L.xScale, y: L.horizonY - L.yScale * Math.sin(alt * DEG) };
}
function vec(alt, az) {                            // [east, north, up]
    var ca = Math.cos(alt * DEG);
    return [ca * Math.sin(az * DEG), ca * Math.cos(az * DEG), Math.sin(alt * DEG)];
}
function altAz(v) {
    return { alt: Math.asin(clamp(v[2], -1, 1)) * RAD, az: norm360(Math.atan2(v[0], v[1]) * RAD) };
}
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// ------------------------------------------------------------------ small astronomy (duplicated)
function daysJ2000(ms) { return ms / 86400000 + 2440587.5 - 2451545.0; }
function sunEcl(ms) {                              // apparent ecliptic longitude of date + equatorial
    var T = (daysJ2000(ms) + 69.2 / 86400) / 36525;
    var L0 = 280.46646 + 36000.76983 * T;
    var M = 357.52911 + 35999.05029 * T;
    var C = (1.914602 - 0.004817 * T) * Math.sin(M * DEG) + 0.019993 * Math.sin(2 * M * DEG) + 0.000289 * Math.sin(3 * M * DEG);
    var om = 125.04 - 1934.136 * T;
    var lam = norm360(L0 + C - 0.00569 - 0.00478 * Math.sin(om * DEG));
    var eps = 23.4392911 - 0.0130042 * T + 0.00256 * Math.cos(om * DEG);
    var ra = norm360(Math.atan2(Math.cos(eps * DEG) * Math.sin(lam * DEG), Math.cos(lam * DEG)) * RAD);
    var dec = Math.asin(Math.sin(eps * DEG) * Math.sin(lam * DEG)) * RAD;
    return { lambda: lam, T: T, ra: ra, dec: dec };
}
// J2000 solar longitude (meteor-shower convention): apparent longitude minus precession
function solarLongitude(date) { var s = sunEcl(msOf(date)); return norm360(s.lambda - 1.397 * s.T); }
function gmst(ms) { var d = daysJ2000(ms), T = d / 36525; return norm360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T); }
function eqToHor(ra, dec, ms, lat, lon) {
    var H = (gmst(ms) + lon - ra) * DEG, d = dec * DEG, p = lat * DEG;
    var alt = Math.asin(clamp(Math.sin(p) * Math.sin(d) + Math.cos(p) * Math.cos(d) * Math.cos(H), -1, 1));
    var az = Math.atan2(-Math.cos(d) * Math.sin(H), Math.sin(d) * Math.cos(p) - Math.cos(d) * Math.cos(H) * Math.sin(p));
    return { alt: alt * RAD, az: norm360(az * RAD) };
}

// the continuous sky value of a weather vector (0 … 4); missing → 0 (clear)
function skyLevel(wx) {
    var s = wx ? wx.sky : 0;
    return typeof s === 'number' && isFinite(s) ? clamp(s, 0, 4) : 0;
}
// ctx.sky (number) wins over ctx.wx.sky
function skyOf(ctx) { return typeof ctx.sky === 'number' && isFinite(ctx.sky) ? clamp(ctx.sky, 0, 4) : skyLevel(ctx.wx); }
// the rainbow's sky window: 0 at levels 1, 2 and 5, 1 at levels 3 and 4, smooth in between
function rainbowSkyWindow(sky) {
    return smoothstep(RAINBOW_SKY[0], RAINBOW_SKY[1], sky) * (1 - smoothstep(RAINBOW_SKY[2], RAINBOW_SKY[3], sky));
}

// ================================================================== RAINBOW
// ctx = {wx: weather vector (constrained), sunAlt}. No random gate, no setting.
// strength = clamp(rain·4)·skyWindow(sky)·fade(sunAlt): rain > 0.03, sun altitude in (0°, 42°), and the
// sky window (only levels 3–4 "Nuageux" / "Très nuageux", faded at the ends; never at 1, 2, 5).
// → {strength 0..1, rain, sky, skyWin, fade}
function rainbow(ctx) {
    ctx = ctx || {};
    var wx = ctx.wx || ctx.weather || {};
    var sunAlt = typeof ctx.sunAlt === 'number' && isFinite(ctx.sunAlt) ? ctx.sunAlt : -90;
    var rain = (wx.precip || 0) * clamp(1 - (wx.snowFrac || 0) - (wx.hailFrac || 0), 0, 1);
    var sky = skyLevel(wx), win = rainbowSkyWindow(sky);
    var res = { strength: 0, rain: rain, sky: sky, skyWin: win, fade: 0 };
    if (!(rain > 0.03) || !(sunAlt > 0 && sunAlt < 42) || !(win > 0)) return res;
    res.fade = smoothstep(0, 2, sunAlt) * (1 - smoothstep(38, 42, sunAlt));
    res.strength = clamp(rain * 4, 0, 1) * win * res.fade;
    if (res.strength < 0.01) res.strength = 0;
    return res;
}

// Draw the bow(s) into the background RGBA buffer (sky rows only). Returns the number of bow pixels
// written (primary + secondary). Cost: one multiply-add per sky pixel + work on the bow pixels.
// Horizontal scale of the rainbow (px per degree of azimuth). The sky mapping is anisotropic (x: xScale px/deg,
// y: yScale·sin(alt)); on tall screens xScale is far below the vertical px/deg and the bow became a tall narrow
// parabola (critic round 3). The bow keeps its antisolar centre column from the shared mapping but spreads
// horizontally at max(xScale, half the vertical px/deg at the horizon): unchanged on 16:9, round on portrait.
function bowScale(L) { return Math.max(L.xScale, 0.5 * L.yScale * DEG); }
function bowCentre(L, sunAz, facingSouth) {        // antisolar azimuth relative to the view centre, and its column
    var d = norm180(sunAz + 180 - (facingSouth ? 180 : 0));
    return { d: d, x: L.W / 2 + d * L.xScale };
}
function drawRainbow(out, L, sunAlt, sunAz, facingSouth, strength) {
    if (!(strength > 0.005) || !(sunAlt > -1 && sunAlt < 43)) return 0;
    var W = L.W, hY = L.horizonY, yS = L.yScale, xS = bowScale(L), bc = bowCentre(L, sunAz, facingSouth);
    var a = vec(-sunAlt, sunAz + 180);             // antisolar point
    var az0 = facingSouth ? 180 : 0, x, y;
    var colDot = new Float32Array(W), colDer = new Float32Array(W);
    var kx = DEG / xS;                             // d(az)/dx in radians per px
    for (x = 0; x < W; x++) {
        var az = ((x + 0.5 - bc.x) / xS + bc.d + az0) * DEG, sa = Math.sin(az), ca = Math.cos(az);
        colDot[x] = sa * a[0] + ca * a[1];
        colDer[x] = (ca * a[0] - sa * a[1]) * kx;   // d(colDot)/dx
    }
    // fast path inside ρ < 37.4° (the widened primary never starts below 41.5 − 3·1.2 = 37.9°)
    var cosLimit = Math.cos(56 * DEG), cosInner = Math.cos(37.4 * DEG);
    var cosDeep = Math.cos((BOW1_IN - 6) * DEG);
    var maxA = BOW_ALPHA * Math.pow(clamp(strength, 0, 1), 0.7);   // gentle gamma: light rain still reads
    var bright = 0.10 * clamp(strength, 0, 1), dim = 0.06 * clamp(strength, 0, 1);
    var c1 = (BOW1_IN + BOW1_OUT) / 2, c2 = (BOW2_IN + BOW2_OUT) / 2;
    var w1 = (BOW1_OUT - BOW1_IN) / 6, w2 = (BOW2_OUT - BOW2_IN) / 6;
    var n = 0;
    var yTop = Math.max(0, Math.ceil(hY - yS));
    for (y = yTop; y < hY; y++) {
        var s = (hY - (y + 0.5)) / yS;             // sin(alt) at the pixel centre
        if (s > 1 || s <= 0) continue;
        var cA = Math.sqrt(1 - s * s), rowU = s * a[2];
        var dCdy = s / (cA * yS), dSdy = -1 / yS;  // d(cosAlt)/dy, d(sinAlt)/dy
        var altDeg = Math.asin(s) * RAD;
        var feet = clamp(altDeg / 2.5, 0, 1);      // last 2.5° above the horizon: dithered fade
        var o = y * W * 4;
        for (x = 0; x < W; x++, o += 4) {
            var cr = cA * colDot[x] + rowU;        // cos(rho)
            if (cr < cosLimit) continue;
            if (cr > cosInner) {                   // inside the primary bow: slightly brighter sky
                var lev = cr > cosDeep ? 1 : 2;
                if (lev === 1 && cr < cosDeep + 0.012 && ((x + y) & 1)) lev = 2;  // dithered step
                var k = lev === 2 ? bright : bright * 0.5;
                out[o] += (255 - out[o]) * k; out[o + 1] += (255 - out[o + 1]) * k; out[o + 2] += (255 - out[o + 2]) * k;
                continue;
            }
            var rho = Math.acos(cr) * RAD;
            // radial pixel size (deg/px) from the analytic gradient of cos(rho)
            var gx = cA * colDer[x], gy = dCdy * colDot[x] + dSdy * a[2];
            var g = Math.sqrt(gx * gx + gy * gy) / Math.max(1e-4, Math.sin(rho * DEG)) * RAD;
            if (g > 1.2) g = 1.2;
            var bw1 = Math.max(w1, g), bw2 = Math.max(w2, g);
            var u1 = (rho - c1) / bw1 + 3, u2 = (rho - c2) / bw2 + 3;
            var col = null, al = 0, band;
            if (u1 < 0) {                          // still inside the primary: brighter sky (upper level)
                out[o] += (255 - out[o]) * bright; out[o + 1] += (255 - out[o + 1]) * bright; out[o + 2] += (255 - out[o + 2]) * bright;
                continue;
            }
            if (u1 < 6) {               // primary: violet inside (u=0) … red outside (u=6)
                band = 5 - Math.floor(u1);
                col = BOW_COLS[band]; al = maxA * BOW_WT[band];
            } else if (u2 >= 0 && u2 < 6) {        // secondary: reversed, fainter
                band = Math.floor(u2);
                col = BOW_COLS[band]; al = maxA * 0.35 * BOW_WT[band];
            } else if (u1 >= 6 && u2 < 0) {        // Alexander's dark band
                out[o] *= 1 - dim; out[o + 1] *= 1 - dim; out[o + 2] *= 1 - dim;
                continue;
            } else continue;
            if (feet < 1) {                        // dithered feet: drop pixels on a checker, then fade
                if (feet < 0.5 && ((x + y) & 1)) continue;
                al *= 0.5 + 0.5 * feet;
            }
            out[o] += (col[0] - out[o]) * al; out[o + 1] += (col[1] - out[o + 1]) * al; out[o + 2] += (col[2] - out[o + 2]) * al;
            n++;
        }
    }
    return n;
}

// Cheap analytic check (no raster): samples the ρ = 41.5° circle (primary) around the antisolar point
// and maps it to the screen. → {frac (fraction of the circle on screen above the horizon), px (visible
// arc length in px), xMean, xMin, xMax, yTop, apexOn (highest point of the circle on screen),
// px2 (same arc length for the secondary bow, ρ = 51.9°)}
function rainbowVisibility(L, sunAlt, sunAz, facingSouth, nSamples) {
    var res = bowArc(L, sunAlt, sunAz, facingSouth, nSamples || 180, (BOW1_IN + BOW1_OUT) / 2);
    res.px2 = bowArc(L, sunAlt, sunAz, facingSouth, nSamples || 180, (BOW2_IN + BOW2_OUT) / 2).px;
    return res;
}
function bowArc(L, sunAlt, sunAz, facingSouth, N, rhoDeg) {
    var a = vec(-sunAlt, sunAz + 180), bc = bowCentre(L, sunAz, facingSouth), bx = bowScale(L);
    // orthonormal basis around a
    var ref = Math.abs(a[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    var b1 = [a[1] * ref[2] - a[2] * ref[1], a[2] * ref[0] - a[0] * ref[2], a[0] * ref[1] - a[1] * ref[0]];
    var nb = Math.sqrt(dot(b1, b1)); b1 = [b1[0] / nb, b1[1] / nb, b1[2] / nb];
    var b2 = [a[1] * b1[2] - a[2] * b1[1], a[2] * b1[0] - a[0] * b1[2], a[0] * b1[1] - a[1] * b1[0]];
    var rho = rhoDeg * DEG, cr = Math.cos(rho), sr = Math.sin(rho);
    var res = { frac: 0, px: 0, xMean: 0, xMin: Infinity, xMax: -Infinity, yTop: Infinity, apexOn: false };
    var prev = null, cnt = 0, apexAlt = -99, apexOnScr = false, yMinSky = L.horizonY - L.yScale;
    for (var i = 0; i <= N; i++) {
        var t = i / N * 2 * Math.PI, ct = Math.cos(t), st = Math.sin(t);
        var p = [a[0] * cr + (b1[0] * ct + b2[0] * st) * sr, a[1] * cr + (b1[1] * ct + b2[1] * st) * sr, a[2] * cr + (b1[2] * ct + b2[2] * st) * sr];
        var h = altAz(p), on = false, sc = null;
        if (h.alt > 0) {
            sc = toScreen(L, h.alt, h.az, facingSouth);
            sc.x = bc.x + norm180(h.az - (facingSouth ? 180 : 0) - bc.d) * bx;   // same horizontal scale as drawRainbow
            on = sc.x >= 0 && sc.x < L.W && sc.y >= Math.max(0, yMinSky) && sc.y < L.horizonY;
        }
        if (i < N && h.alt > apexAlt) { apexAlt = h.alt; apexOnScr = on; }
        if (on) {
            if (i < N) { cnt++; res.xMean += sc.x; }
            res.xMin = Math.min(res.xMin, sc.x); res.xMax = Math.max(res.xMax, sc.x); res.yTop = Math.min(res.yTop, sc.y);
            if (prev) res.px += Math.sqrt((sc.x - prev.x) * (sc.x - prev.x) + (sc.y - prev.y) * (sc.y - prev.y));
            prev = sc;
        } else prev = null;
    }
    res.frac = cnt / N;
    res.xMean = cnt ? res.xMean / cnt : NaN;
    res.apexOn = apexOnScr;
    return res;
}

// ================================================================== AURORA
// Centred dipole: north geomagnetic pole 80.8° N, 72.8° W.
var GM_LAT = 80.8, GM_LON = -72.8;
function geomagneticLatitude(lat, lon) {
    var s = Math.sin(lat * DEG) * Math.sin(GM_LAT * DEG) + Math.cos(lat * DEG) * Math.cos(GM_LAT * DEG) * Math.cos((lon - GM_LON) * DEG);
    return Math.asin(clamp(s, -1, 1)) * RAD;
}
// initial bearing (deg from north) from the observer to the geomagnetic pole of its hemisphere
function poleBearing(lat, lon, mlat) {
    var pl = mlat >= 0 ? GM_LAT : -GM_LAT, plo = mlat >= 0 ? GM_LON : GM_LON + 180;
    var p1 = lat * DEG, p2 = pl * DEG, dl = (plo - lon) * DEG;
    var y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return norm360(Math.atan2(y, x) * RAD);
}
function nightIndex(ms, lon) { return Math.floor(ms / 86400000 + lon / 360 + 0.5); }
// c in [AUR_C0, AUR_C0 + AUR_C1]
var AUR_C0 = 0.6, AUR_C1 = 0.7, AUR_RAMP = 5, AUR_HORIZON = 5;   // were 0.75 / 0.75 / 8 / 6
function nightCoefficient(ms, lat, lon) { return AUR_C0 + AUR_C1 * hash(nightIndex(ms, lon), Math.round(lat), Math.round(lon), 1); }
function substorm(ms, lat, lon) {                  // smooth value noise, knots every 15 min, [0.25, 1]
    var k = ms / 900000, i = Math.floor(k), f = k - i;
    f = f * f * (3 - 2 * f);
    var a = 0.25 + 0.75 * hash(i, Math.round(lat), Math.round(lon), 2);
    var b = 0.25 + 0.75 * hash(i + 1, Math.round(lat), Math.round(lon), 2);
    return a + (b - a) * f;
}

// ctx = {date (Date|ms), lat, lon, kp (number|null), sunAlt, moonAlt, moonFraction,
//        sky (continuous sky 0..4; or wx = weather vector to read it from), fog, seed}
// Clear-sky factor 1 − smoothstep(0.5, 1.5, sky): a few cirrus (level 2) halve it, cumulus (level 3+) hide it.
// → {strength, reach (strength without the substorm term: sets the curtains' height on screen), hue (0 green …
//    1 red/purple dominated), mlat, kpEff, coef, edge, potential, storm,
//    factors {dark, clear, moon, fog, season}, night, tMs, lat, lon, facingSouth, pole (bearing),
//    curtains: [{id, sKm, hTop, lenFrac (0 = endless main arc), cxFrac, vFrac, fold, bright, shimmer {period, amp, phase}}]}
function aurora(ctx) {
    ctx = ctx || {};
    var ms = msOf(ctx.date || 0), lat = +ctx.lat || 0, lon = +ctx.lon || 0;
    var mlat = geomagneticLatitude(lat, lon), m = Math.abs(mlat);
    var res = { strength: 0, hue: 0, mlat: mlat, kpEff: 0, coef: 0, edge: 90, potential: 0, storm: 0,
                factors: null, night: nightIndex(ms, lon), tMs: ms, lat: lat, lon: lon, facingSouth: lat >= 0,
                pole: poleBearing(lat, lon, mlat), curtains: [], seed: ctx.seed | 0, reach: 0 };
    var forced = !!ctx.force;                      // settings: "force the aurora" (any place, any Kp; night only)
    if (!forced && (ctx.kp === null || ctx.kp === undefined || !isFinite(ctx.kp))) return res;
    var c = nightCoefficient(ms, lat, lon), kpEff = Math.max(0, forced ? 0 : ctx.kp) * c;
    if (forced) kpEff = Math.max(kpEff, clamp((66.5 - (m - 2)) / 2.05, 5, 9));
    var edge = 66.5 - 2.05 * kpEff;
    var potential = clamp((m - (edge - AUR_HORIZON)) / AUR_RAMP, 0, 1);   // visible on the horizon from AUR_HORIZON° away
    var st = substorm(ms, lat, lon);
    var sunAlt = isFinite(ctx.sunAlt) ? ctx.sunAlt : 0;
    var sky = skyOf(ctx);
    var dark = clamp((-sunAlt - 10) / 6, 0, 1);
    var clear = 1 - smoothstep(AURORA_SKY[0], AURORA_SKY[1], sky);
    var moon = 1 - 0.4 * clamp(ctx.moonFraction || 0, 0, 1) * ((ctx.moonAlt || -90) > 0 ? 1 : 0);
    var fog = 1 - clamp(ctx.fog || 0, 0, 1);
    var season = 1;
    if (AURORA_WINTER_ONLY) {                      // winter half-year of the observer's hemisphere
        var lam = sunEcl(ms).lambda;
        season = (lat >= 0 ? lam >= 180 : lam < 180) ? 1 : 0;
    }
    var s = potential * st * dark * clear * moon * fog * season;
    if (forced) s = Math.max(s, dark * fog * Math.max(0.8, st));
    res.kpEff = kpEff; res.coef = c; res.edge = edge; res.potential = potential; res.storm = st;
    res.factors = { dark: dark, clear: clear, moon: moon, fog: fog, season: season };
    if (s < 0.04) return res;
    res.strength = clamp(s, 0, 1);
    res.reach = clamp(s / Math.max(st, 1e-6), 0, 1);   // the strength without the substorm term (steady within a Kp slot)
    var behindKm = (edge - m) * 111;               // > 0: the oval is poleward of the observer
    res.hue = clamp(behindKm / 600, 0, 1) * 0.75 + clamp((kpEff - 5) / 5, 0, 1) * 0.25;
    // curtains: arcs at geomagnetic latitudes inside the band [edge, edge + bw], laid out per night
    // (when the observer is poleward of the edge the band reaches at least past the zenith, so a strong
    // storm seen from inside the oval still has curtains overhead, not only on the far horizon)
    // when the observer is INSIDE the oval (|mlat| > edge) the curtains converge on the observer:
    // their distance is the one they had when the edge reached the observer, shrunk as the oval expands
    // further (depth = m − edge), down to 50 % (closer would lift the curtain foot above the screen). Before, they stayed pinned to the far
    // equatorward edge, so a stronger storm gave smaller, lower curtains; now size and height never
    // decrease with Kp (the distance is continuous at the crossing and non-increasing beyond it).
    var bw = 4 + 0.6 * kpEff, nt = res.night, sd = res.seed;
    var inside = m > edge, shrink = inside ? Math.max(0.5, 1 - (m - edge) / 8) : 1;
    if (inside) bw = 4 + 0.6 * Math.max(0, (66.5 - m) / 2.05);   // the band width when the edge crossed the observer
    for (var k = 0; k < 4; k++) {
        var h1 = hash(nt, k, sd, 31), h2 = hash(nt, k, sd, 32), h3 = hash(nt, k, sd, 33), h4 = hash(nt, k, sd, 34);
        var fBand = k === 0 ? 0.05 + 0.15 * h1 : 0.2 + 0.7 * h1;
        var fadeIn = clamp(res.reach * 3.5 + 1 - k, 0, 1);       // more curtains when stronger (steady: no substorm term)
        var bright = res.strength * (k === 0 ? 1 : 0.55 + 0.35 * h2) * fadeIn;
        if (bright < 0.04) continue;
        res.curtains.push({
            id: k,
            sKm: (inside ? bw * fBand * shrink : edge + bw * fBand - m) * 111,   // signed ground distance, + = poleward
            hTop: 170 + 90 * h3 + 60 * clamp(kpEff / 9, 0, 1),
            lenFrac: k === 0 ? 0 : 0.6 + 0.6 * h4,   // 0 = the main arc, horizon to horizon
            cxFrac: hash(nt, k, sd, 35),
            // drift ≤ 0.0001·W px/s (≤ 3 px per minute at 480): the arch geometry under a curtain is fixed
            // on screen, so QML's translation between repaints must stay small. The main arc does not drift.
            vFrac: k === 0 ? 0 : (hash(nt, k, sd, 36) < 0.5 ? -1 : 1) * (0.00004 + 0.00006 * hash(nt, k, sd, 37)),
            fold: 25 + 45 * hash(nt, k, sd, 38),
            bright: bright,
            // slow shimmer: whole-sprite opacity, 7–15 s period, ≤ 22 % depth
            shimmer: { period: 7 + 8 * hash(nt, k, sd, 39), amp: 0.06 + 0.16 * res.strength * hash(nt, k, sd, 40), phase: hash(nt, k, sd, 41) }
        });
    }
    return res;
}

// Paint the curtains of an aurora() result as ≤ 4 RGBA sprites (straight alpha, quantized pixel-art levels).
// → [{id, x, y, w, h, buf, drift (px/s, QML adds drift·(t − tPaint) to x), shimmer {period s, amp, phase},
//    painted}]. x/y are internal-pixel screen coords at state.tMs. opts (tests only): {bandOnly: true} paints
// only the weak horizon glow band of the main curtain.
// Look: every curtain is a soft, irregular ribbon of VERTICAL RAYS standing on a nearly flat foot
// line (gentle folds of a few px, the ends sink by ≤ a few px: no dome). Brightest just above the foot (a soft
// 2–3 px lower fringe), green at the base fading upward into red then purple; ray heights and brightness vary
// at three scales (single rays, ray bundles, slow swells) and the rays bunch up where the curtain folds
// (column density of a folded ribbon), which makes the bright folds. Toward both ends the rays get shorter,
// fainter and sparser (whole rays drop out) — no vertical cut edge, no rectangle. Every texture is keyed on the
// curtain-local column and on slowly morphing noise, so the sprite drifted by QML matches the next repaint.
// The WEAK aurora is the main curtain's faint glow band along the horizon; a weak aurora only adds short faint rays.
// The 4 alpha levels of the band (AUR_A8) and the 6 levels of the rays (RAY_A8) are the only alpha values.
var AUR_ROW = [0.04, 0.15, 0.0, 0.11, 0.19, 0.07, 0.13, 0.02, 0.17, 0.09, 0.05, 0.14, 0.01, 0.18, 0.1, 0.06];   // band: slow 4-row variation
var AUR_A8 = [56, 97, 143, 189];          // band alpha levels = round(AUR_ALPHA · 255)
var AUR_FOOT_MAX = 40;                     // deg: highest curtain foot on screen
var RAY_NL = 6;                            // ray intensity levels
var RAY_A8 = [44, 72, 104, 138, 172, 206];
var RAY_GREEN = [[34, 128, 100], [42, 160, 112], [54, 192, 124], [76, 216, 138], [112, 236, 158], [164, 250, 192]];
var RAY_RED = [[150, 44, 110], [178, 50, 120], [204, 60, 130], [226, 76, 142], [240, 104, 160], [250, 140, 184]];
var RAY_PURPLE = [[112, 56, 168], [132, 64, 186], [152, 76, 202], [172, 92, 216], [190, 112, 228], [208, 140, 238]];
// immutable LUTs: vertical ray profile above the base (exp decay × fade over the top 28 %), 64 steps of f in [0.05, 1];
// a 32-step sine for the ragged level edges along each ray
var RAY_PROF = (function () { var t = []; for (var i = 0; i <= 64; i++) { var f = 0.05 + 0.95 * (i + 0.5) / 64; t.push(Math.exp(-1.6 * (i + 0.5) / 64) * (1 - smoothstep(0.72, 1, f))); } return t; })();
var RAY_SIN = (function () { var t = []; for (var i = 0; i < 32; i++) t.push(0.14 * Math.sin(i * Math.PI / 16)); return t; })();
function auroraSprites(A, W, H, L, opts) {
    var out = [];
    if (!A || !(A.strength > 0) || !A.curtains || !A.curtains.length) return out;
    L = L || layout(W, H);
    var bandOnly = !!(opts && opts.bandOnly);
    // module tables as locals (hot pixel loop: a local read is much cheaper than a library-scope one)
    var PROF = RAY_PROF, SINT = RAY_SIN, RA8 = RAY_A8, RG = RAY_GREEN, RR = RAY_RED, RP = RAY_PURPLE, NL = RAY_NL;
    var BA8 = AUR_A8, BG = AUR_GREEN, BR = AUR_RED, BROW = AUR_ROW;
    var hY = L.horizonY, yS = L.yScale, xS = L.xScale, fs = A.facingSouth, top = Math.max(0, Math.ceil(hY - yS));
    var sy = Math.max(1, hY / 212), sx = Math.max(1, W / 480);
    // seconds since the local noon that started this night (continuous all night)
    var tN = (A.tMs / 86400000 + A.lon / 360 + 0.5 - A.night) * 86400;
    var redStart = clamp(0.62 - 0.5 * A.hue, 0.08, 0.62), purpleGap = 0.2 + 0.1 * (1 - A.hue);
    // horizon band (main curtain only): height and intensity non-decreasing in strength
    var sg = clamp(A.strength, 0, 1);
    var kq = clamp((A.kpEff - 3) / 6, 0, 1), hK = 0.25 + 0.75 * smoothstep(0.3, 0.9, (A.reach >= 0 ? A.reach : sg) * (0.7 + 0.3 * clamp(A.storm, 0, 1)));
    var bandH = Math.round((5 + 20 * Math.pow(sg, 0.7) + 10 * kq * sg) * sy), bandI = 1.05 + 1.1 * sg;
    // strong aurora: the curtains carry the show; the horizon band gets lower, with a ragged top and its
    // faint level thinning out upward, so it never reads as a flat slab or a mound. Weak aurora (sg ≤ 0.5): unchanged.
    var bS = smoothstep(0.5, 0.9, sg);
    if (bS > 0) bandH = Math.max(1, Math.round(bandH * lerp(1, 0.45, bS)));
    for (var ci = 0; ci < A.curtains.length; ci++) {
        var C = A.curtains[ci], id = C.id;
        var v = C.vFrac * W, endless = !(C.lenFrac > 0), len = endless ? 1e9 : C.lenFrac * W, hl = len / 2;
        var M = Math.ceil(Math.abs(v) * 65) + 2;   // painted margin beyond the screen edges
        var cx;                                    // curtain centre (px)
        if (endless) cx = C.cxFrac * 4096 + v * tN;  // only the ray pattern moves
        else {                                     // ping-pong between 10 % and 90 % of the width
            var R = 0.8 * W, pos = C.cxFrac * 2 * R + Math.abs(v) * tN;
            pos = pos % (2 * R);
            if (v < 0) pos = 2 * R - pos;
            if (pos < R) cx = 0.1 * W + pos; else { cx = 0.1 * W + 2 * R - pos; v = -v; }   // v = current velocity
        }
        var cxi = Math.round(cx), band = endless && ci === 0;
        // the main curtain lives in its own hashed azimuth window (centre ±20°, half-span 20–55°)
        // (a near / overhead arc spreads wider, up to +40°: it never gets smaller when Kp brings it closer)
        var wC = (hash(A.night, id, A.seed, 42) - 0.5) * (id === 0 ? 40 : 70);
        var wS = 20 + 35 * hash(A.night, id, A.seed, 43) + 40 * clamp((160 - Math.abs(C.sKm)) / 110, 0, 1);
        // foot fold: a slow wave along the curtain (amplitude 2–5 px, wavelength 60–150 px) + value noise
        var fA = (2 + 3 * hash(A.night, id, A.seed, 44)) * sy, fL = (60 + 90 * hash(A.night, id, A.seed, 45)) * sx, fP = 6.283 * hash(A.night, id, A.seed, 46);
        // ---- curtain geometry: scalars at the curtain's reference distance (no per-column perspective: no dome)
        var D0 = Math.max(50, Math.abs(C.sKm)), drop = D0 * D0 / (2 * EARTH_R_KM);
        var eb = Math.atan2(100 - drop, D0) * RAD, et = Math.atan2(C.hTop - drop, D0) * RAD;
        var rays = !bandOnly && et > 0.3;
        // weak: the foot and the height scale with the strength (hK); strong: the geometric place with tall rays.
        // Overhead (oval past the observer): foot held at AUR_FOOT_MAX, the curtain grows upward to the zenith row.
        var ext = Math.max(et - Math.max(0, eb), 0.85 * Math.atan2(C.hTop - 100, D0) * RAD) * hK;
        var foot0 = Math.min(hY - 0.5, hY - yS * Math.sin(clamp(eb * hK, 0, AUR_FOOT_MAX) * DEG));
        var Hc = yS * ext * DEG;
        var sag = Math.min(5 * sy, 1 + 0.03 * (hY - foot0));   // the ends sink by a few px only
        // folds: x(s) = s + (q/k)·sin(k s + p); the column density 1/x'(s) brightens the folds and packs the rays
        var q = 0.3 + 0.4 * hash(A.night, id, A.seed, 47), kd = 6.283 / ((45 + 70 * hash(A.night, id, A.seed, 48)) * sx);
        var pd = 6.283 * hash(A.night, id, A.seed, 49) + 6.283 * tN / (5400 + 3600 * hash(A.night, id, A.seed, 50));
        // a nearer curtain looks a little brighter (its rays fill more pixels): with the wider near arc this keeps
        // the lit area growing with Kp although a rising foot leaves less room under the zenith row
        var bright = Math.pow(clamp(C.bright, 0, 1), 0.6) * (1 + 0.3 * clamp((300 - Math.abs(C.sKm)) / 250, 0, 1));
        var x0 = Math.max(-M, Math.floor(cx - hl)), x1 = Math.min(W + M, Math.ceil(cx + hl));
        if (x1 - x0 < 2) continue;
        var n = x1 - x0, yt = new Int16Array(n), ye = new Int16Array(n), yb = new Float32Array(n), ytr = new Float32Array(n);
        var inten = new Float32Array(n), bk = new Float32Array(n);
        var minY = 99999, maxY = -1, i, x;
        for (i = 0; i < n; i++) {
            x = x0 + i;
            yt[i] = -1; ye[i] = -1;
            var lx = x - cxi;                      // curtain-local column (moves with the curtain)
            // display compromise: the arc is drawn in the half of the sky the viewer faces (mirrored when it is
            // really poleward, i.e. behind a viewer who faces the equator)
            var relAz = (x + 0.5 - W / 2) / xS, ar = Math.abs(relAz);
            if (ar >= 105) continue;
            var sideB = band ? 1 - smoothstep(35, 88, ar) : 0;
            var a = 99999, bEnd = -1;
            if (band && sideB > 0) {               // faint glow band along the horizon
                bk[i] = sideB * (0.75 + 0.25 * mnoise(lx / 31, tN, 1800, id, 9));
                a = Math.max(top, hY - bandH); bEnd = hY - 1;
            }
            if (rays) {
                var u = endless ? (relAz - wC) / wS : lx / hl, au = Math.abs(u);
                var e = (1 - smoothstep(0.3, 1, au)) * (1 - smoothstep(45, 100, ar));
                // ragged ends: whole rays drop out (per column) while the rest fades
                if (e > 0 && hashI(lx, id, 53, 0) < e * 2.4 - 0.04) {
                    var s = lx - q / kd * Math.sin(kd * lx + pd);
                    var dens = clamp(1 / (1 + q * Math.cos(kd * s + pd)), 0.65, 2.0);
                    var ray = 0.65 * mnoise(s / 2.3, tN, 600, id, 8) + 0.35 * mnoise(s / 4.7, tN, 900, id, 13), bund = mnoise(s / (8 * sx), tN, 1200, id, 12);
                    var swell = mnoise(lx / (37 * sx), tN, 1800, id, 7);
                    inten[i] = Math.min(1.05, 2.4 * bright * e * (0.6 + 0.4 * swell) * (0.35 + 0.65 * bund) * (0.12 + 1.15 * ray * ray) * Math.pow(dens, 0.6));
                    var uu = Math.min(1, au);
                    var ybf = Math.min(hY - 0.5, foot0 + sag * uu * uu + fA * Math.sin(6.283 * lx / fL + fP) + 0.5 * fA * (mnoise(lx / 17, tN, 1800, id, 11) * 2 - 1));
                    // curtain height: a soft minimum with the room left under the zenith row (an overhead curtain keeps
                    // its ragged ray tops instead of a flat cut), then the per-ray variation
                    // slow swells along the curtain (a ragged silhouette, never a flat top), shorter toward the ends,
                    // then a soft minimum with the (ragged) room left under the zenith row: an overhead curtain keeps
                    // ragged ray tops near the top of the sky instead of a flat cut
                    var sw = 0.65 * mnoise(lx / (50 * sx), tN, 2400, id, 14) + 0.35 * mnoise(lx / (17 * sx), tN, 1800, id, 15);
                    var hB = Hc * (0.5 + 0.65 * sw);
                    var cap = Math.max(2, ybf - top - 2) * (0.66 + 0.24 * mnoise(lx / (7 * sx), tN, 900, id, 10) + 0.1 * ray), xr = hB / cap;
                    xr = xr * xr; xr = xr * xr;
                    hB = hB / Math.sqrt(Math.sqrt(Math.sqrt(1 + xr * xr))) * (0.08 + 0.92 * Math.pow(e, 1.3));
                    var hcol = hB * (0.55 + 0.25 * mnoise(s / (13 * sx), tN, 900, id, 6) + 0.2 * ray + 0.12 * (Math.min(dens, 1.8) - 1));
                    var ytf = Math.max(ybf - hcol, top);
                    if (inten[i] > 0.01 && ybf - ytf > 1) {
                        yb[i] = ybf; ytr[i] = ytf;
                        a = Math.min(a, Math.max(top, Math.floor(ytf)));
                        bEnd = Math.max(bEnd, Math.min(hY - 1, Math.ceil(ybf + 2.5)));
                    } else inten[i] = 0;
                }
            }
            if (bEnd < a) continue;
            yt[i] = a; ye[i] = bEnd;
            if (a < minY) minY = a;
            if (bEnd > maxY) maxY = bEnd;
        }
        if (maxY < minY) continue;
        var w = n, h = maxY - minY + 1, buf = new Uint8ClampedArray(w * h * 4), painted = 0;
        for (i = 0; i < n; i++) {
            if (yt[i] < 0) continue;
            var lxi = x0 + i - cxi, span = Math.max(1, yb[i] - ytr[i]), I = inten[i];
            // band: per-column level threshold (a ray end, not a dither pattern) + a slow 4-row variation
            var thc = hashI(lxi, id, 51, 0) * 0.64 + 0.1, tk = (lxi * 5 + id * 3) & 15;
            // rays: per-column threshold + a slow per-column wave along y (ragged level edges, no rows, no blocks)
            var rth = 0.15 + 0.5 * hashI(lxi, id, 54, 0), rph = (32 * hashI(lxi, id, 55, 0)) | 0, hj = 0.1 * (hashI(lxi, id, 56, 0) - 0.5);
            var kI = I * (NL + 0.6), fRed = redStart - hj, fPur = redStart + purpleGap - hj, yb0 = yb[i], inv = 1 / span;
            var bki = bk[i], bTop = band && bki > 0 ? hY - bandH : 99999, hueB = 0.55 + 0.4 * (1 - A.hue);
            var bHc = bandH;                              // this column's band height (ragged top when strong)
            if (bS > 0 && bTop < 99999) { bHc = Math.max(1, bandH * lerp(1, 0.6 + 0.4 * hashI(lxi, id, 57, 0), bS)); bTop = hY - Math.round(bHc); }
            for (var y = yt[i], yEnd = ye[i]; y <= yEnd; y++) {
                var al = 0, col = null;
                if (I > 0) {
                    var dy = yb0 - (y + 0.5), f = dy * inv, prof = 0;
                    if (dy < 0) { if (dy > -2.5) prof = 0.45 + 0.18 * dy; }               // soft lower fringe (2.5 px)
                    else if (f < 0.05) prof = 0.6 + 8 * f;
                    else if (f < 1) prof = PROF[((f - 0.05) * 67.37) | 0];
                    if (prof > 0) {
                        // ≥ 0 always (rth ≥ 0.15 > the 0.14 wave): | 0 is a floor
                        var lev = (kI * prof + rth + SINT[(y * 2 + rph) & 31]) | 0;
                        if (lev > NL) lev = NL;
                        if (lev > 0) {
                            al = RA8[lev - 1];
                            col = f > fPur ? RP[lev - 1] : (f > fRed ? RR[lev - 1] : RG[lev - 1]);
                        }
                    }
                }
                if (y >= bTop) {
                    var fb = (hY - (y + 0.5)) / bHc;       // 0 at the horizon, 1 at the band top
                    if (fb >= 0 && fb < 1) {
                        var th = thc + BROW[(tk + ((y - hY) >> 2)) & 15];
                        var lb = Math.floor(bki * bandI * (1 - fb) * (1 - 0.4 * fb) + th * 0.9);
                        if (lb > 2) lb = 2;
                        if (lb === 1 && bS > 0 && fb > 0.5 && hashI(lxi, y, 58, id) < bS * smoothstep(0.5, 0.95, fb)) lb = 0;
                        if (lb > 0 && BA8[lb - 1] > al) {
                            al = BA8[lb - 1];
                            col = fb > hueB + (th - 0.5) * 0.2 ? BR[lb - 1] : BG[lb - 1];
                        }
                    }
                }
                if (!al) continue;
                var o = ((y - minY) * w + i) * 4;
                buf[o] = col[0]; buf[o + 1] = col[1]; buf[o + 2] = col[2]; buf[o + 3] = al;
                painted++;
            }
        }
        if (!painted) continue;
        out.push({ id: id, x: x0, y: minY, w: w, h: h, buf: buf, drift: v, shimmer: C.shimmer, painted: painted });
    }
    return out;
}

// ================================================================== METEORS
var FORCED_METEOR_RATE = 150;                // meteors per hour on screen
function showerZHR(S, lam) {
    var dl = norm180(lam - S.lmax), dFrom = norm180(lam - S.from), dTo = norm180(S.to - lam);
    if (dFrom < 0 || dTo < 0) return 0;            // outside the active window
    var z = S.zhr * Math.pow(10, -(dl < 0 ? S.bRise : S.bFall) * Math.abs(dl));
    return Math.max(z, SHOWER_FLOOR_ZHR);
}

// sky = {sunAlt, moonAlt, moonFraction, sky (continuous sky 0..4; or wx to read it from), summer (season
//        weight 0..1, optional), seed}. Showers are never gated by clouds (hidden by z-order); sporadics need a
//        clear sky (sky < 0.5).
// → MC = {ms, lat, lon, facingSouth, seed, lambda, dark, total, sources: [{id, name, zhr, rate (/h on
//    screen), radAlt, radAz, speed}]} (sources: the 3 showers then 'SPO' sporadic, radAlt null)
function meteorContext(date, lat, lon, sky) {
    sky = sky || {};
    var ms = msOf(date), lam = solarLongitude(ms);
    var sunAlt = isFinite(sky.sunAlt) ? sky.sunAlt : 0;
    var dark = clamp((-sunAlt - 8) / 6, 0, 1);
    var moonF = 1 - 0.5 * clamp(sky.moonFraction || 0, 0, 1) * ((sky.moonAlt || -90) > 0 ? 1 : 0);
    var skyV = skyOf(sky);
    var MC = { ms: ms, lat: lat, lon: lon, facingSouth: lat >= 0, seed: sky.seed | 0, lambda: lam, dark: dark, total: 0, sources: [] };
    for (var i = 0; i < SHOWERS.length; i++) {
        var S = SHOWERS[i], z = showerZHR(S, lam), rate = 0, rad = null;
        if (z > 0) {
            rad = eqToHor(S.ra, S.dec, ms, lat, lon);
            rate = z * Math.max(0, Math.sin(rad.alt * DEG)) * moonF * dark * METEOR_VISUAL;
        }
        MC.sources.push({ id: S.id, name: S.name, zhr: z, rate: rate, radAlt: rad ? rad.alt : null, radAz: rad ? rad.az : null, speed: S.speed });
        MC.total += rate;
    }
    var summer = isFinite(sky.summer) ? clamp(sky.summer, 0, 1)
        : 1 - smoothstep(30, 60, Math.abs(norm180(sunEcl(ms).lambda - (lat >= 0 ? 135 : 315))));
    var spo = SPORADIC_RATE * summer * (1 - smoothstep(SPORADIC_SKY[0], SPORADIC_SKY[1], skyV)) * dark;
    MC.sources.push({ id: 'SPO', name: 'Sporadic', zhr: 0, rate: spo, radAlt: null, radAz: null, speed: 1 });
    MC.total += spo;
    if (sky.force) {                               // settings: "force a meteor shower" (night only, hidden by clouds)
        var fr = FORCED_METEOR_RATE * dark;
        MC.sources.push({ id: 'FORCE', name: 'Forced shower', zhr: 0, rate: fr, radAlt: null, radAz: null, speed: 1.2 });
        MC.total += fr;
    }
    return MC;
}

// the event of source i in slot s, or null
function meteorEvent(MC, s, i) {
    var src = MC.sources[i];
    if (!src || !(src.rate > 0)) return null;
    if (hash(s, i, MC.seed, 101) >= src.rate * METEOR_SLOT / 3600) return null;
    var r = function (k) { return hash(s, i, MC.seed, 102 + k); };
    var fireball = r(6) < 0.04;
    var ev = {
        slot: s, src: i, start: (s + r(0)) * METEOR_SLOT, dur: 0.4 + 0.8 * r(1),
        alt: 15 + 60 * r(2), relAz: (r(3) * 2 - 1) * 120, omega: (15 + 20 * r(4)) * src.speed,
        tail: 4 + Math.floor(7 * r(5)), fireball: fireball,
        radAlt: src.radAlt, radAz: src.radAz
    };
    if (fireball) { ev.dur += 0.4; ev.tail += 5; }
    if (ev.radAlt === null) { ev.radAlt = -30 + 60 * r(7); ev.radAz = 360 * r(8); }   // sporadic pseudo-radiant
    return ev;
}

// position (unit vector) of the meteor head after `age` seconds, moving AWAY from the radiant
function meteorPath(ev, facingSouth) {
    var p = vec(ev.alt, norm360(ev.relAz + (facingSouth ? 180 : 0)));
    var r = vec(ev.radAlt, ev.radAz), rp = dot(r, p);
    var t = [rp * p[0] - r[0], rp * p[1] - r[1], rp * p[2] - r[2]], nt = Math.sqrt(dot(t, t));
    if (nt < 1e-6) {                               // starting on (or opposite to) the radiant: pick a downward path
        t = [-p[0] * p[2], -p[1] * p[2], 1 - p[2] * p[2]]; t = [-t[0], -t[1], -t[2]]; nt = Math.sqrt(dot(t, t)) || 1;
    }
    return { p: p, t: [t[0] / nt, t[1] / nt, t[2] / nt] };
}
function meteorDir(path, theta) {                  // theta in radians
    var c = Math.cos(theta), s = Math.sin(theta), p = path.p, t = path.t;
    return [p[0] * c + t[0] * s, p[1] * c + t[1] * s, p[2] * c + t[2] * s];
}

// Rects for the meteor canvas at time tSec (seconds, any epoch; typically nowMs / 1000).
function meteorRects(MC, L, facingSouth, tSec) {
    var rects = [];
    if (!MC || !(MC.total > 0)) return rects;
    var s0 = Math.floor(tSec / METEOR_SLOT);
    for (var s = s0 - METEOR_LOOKBACK; s <= s0; s++) {
        for (var i = 0; i < MC.sources.length; i++) {
            var ev = meteorEvent(MC, s, i);
            if (!ev) continue;
            var age = tSec - ev.start;
            if (age < 0 || age > ev.dur) continue;
            drawMeteor(rects, L, facingSouth, ev, age);
        }
    }
    return rects;
}
function drawMeteor(rects, L, facingSouth, ev, age) {
    var path = meteorPath(ev, facingSouth);
    var th = ev.omega * age * DEG;
    var hd = altAz(meteorDir(path, th));
    if (hd.alt <= 0) return;
    var H = toScreen(L, hd.alt, hd.az, facingSouth);
    var bk = altAz(meteorDir(path, Math.max(0, th - 1.5 * DEG)));
    var B = toScreen(L, bk.alt, bk.az, facingSouth);
    var dx = H.x - B.x, dy = H.y - B.y, m = Math.max(Math.abs(dx), Math.abs(dy));
    if (m < 1e-3 || th < 1e-6) { dx = 0; dy = -1; } else { dx /= m; dy /= m; }   // one pixel per step along the major axis
    // travelled distance on screen limits the tail length
    var S0 = altAz(path.p), P0 = toScreen(L, S0.alt, S0.az, facingSouth);
    var trav = Math.max(Math.abs(H.x - P0.x), Math.abs(H.y - P0.y));
    var n = Math.min(ev.tail, Math.floor(trav));
    var env = Math.min(1, age / (0.15 * ev.dur)) * (1 - smoothstep(0.55 * ev.dur, ev.dur, age));
    if (env <= 0.02) return;
    var hx = Math.round(H.x), hy = Math.round(H.y), sz = ev.fireball ? 2 : 1;
    var head = ev.fireball ? [225, 255, 170] : [255, 255, 240], tailC = ev.fireball ? [150, 230, 120] : [175, 205, 255];
    for (var k = n; k >= 1; k--) {                 // tail first, head drawn last (on top)
        var a = env * (1 - k / (n + 1)) * 0.85;
        a = Math.round(a * 4) / 4;                 // 4 alpha levels (pixel art)
        if (a <= 0) continue;
        var tx = hx - Math.round(dx * k), ty = hy - Math.round(dy * k);
        pushRect(rects, L, tx, ty, 1, 1, tailC, a);
        if (ev.fireball && k <= n / 2) pushRect(rects, L, tx + Math.round(dy), ty - Math.round(dx), 1, 1, tailC, Math.round(a * 2) / 4);
    }
    pushRect(rects, L, hx - (sz >> 1), hy - (sz >> 1), sz, sz, head, Math.round(env * 4) / 4);
}
function pushRect(rects, L, x, y, w, h, c, a) {
    if (a <= 0 || x < 0 || y < 0 || x + w > L.W || y + h > L.horizonY) return;
    rects.push({ x: x, y: y, w: w, h: h, r: c[0], g: c[1], b: c[2], a: a });
}

// Start time (s) of the next meteor that is still to come or in flight at tSec, scanning ≤ 120 s
// ahead; null if none (QML then sleeps until the next per-minute context).
function nextMeteorStart(MC, tSec) {
    if (!MC || !(MC.total > 0)) return null;
    var s0 = Math.floor(tSec / METEOR_SLOT), best = null;
    for (var s = s0 - METEOR_LOOKBACK; s <= s0 + METEOR_SCAN; s++) {
        for (var i = 0; i < MC.sources.length; i++) {
            var ev = meteorEvent(MC, s, i);
            if (!ev || ev.start + ev.dur < tSec) continue;
            if (best === null || ev.start < best) best = ev.start;
        }
        if (best !== null && best <= (s + 1) * METEOR_SLOT) break;  // later slots start later
    }
    return best;
}

.pragma library
// BitDay - vegetation: a few pixel-art trees and flowers painted into the scene buffer.
// Geometry (placement, trunks, branches, leaf clumps, flower spots) depends only on
// (seed, W, H). Season, snow, light and wind only change colours and per-pixel visibility,
// through fixed per-element hash thresholds, so seasonal changes are continuous.
// every tree is also available as a stand-alone RGBA sprite holding one frame per crown
// shear (-3..+3 px at the top, pines -2..+2), so QML can sway it by switching frames; the
// ground items (flowers, shadows, fallen leaves) are painted separately by paintGround.
// Pipeline of one frame: crown raster -> snow -> shear -> outline -> pocket filling. With
// shear 0 that is exactly the v2 order (v2 sheared before the snow, which would make the
// snow pattern flicker between frames).
// Everything lives in a closure: module-level globals are slow to look up in some JS
// engines (node's vm contexts) and nothing here is per-instance state anyway.
var VegImpl = (function (Math, Uint8Array, Uint8ClampedArray, Int32Array) {

    // ---------------------------------------------------------------------------------------
    // Materials and palettes
    var M_EMPTY = 0, M_TWIG = 1, M_BRANCH = 2, M_TRUNK = 3, M_LEAF = 4, M_NEEDLE = 5, M_SNOW = 6, M_LINE = 7;

    var P_WOOD = 0, P_SPRING = 1, P_SUMMER = 2, P_AUT_OR = 3, P_AUT_RED = 4, P_AUT_YEL = 5,
        P_BROWN = 6, P_PINE = 7, P_SNOW = 8, P_BLOSSOM = 9;
    var OUT = 4; // shade index of the outline colour

    // Colours at noon. Each palette: shade 0 (dark) .. 3 (light), then the outline.
    var PALETTES = [
        [[78, 55, 46], [106, 76, 56], [136, 100, 70], [160, 122, 84], [46, 36, 38]],        // wood
        [[58, 128, 66], [88, 166, 66], [128, 200, 74], [172, 226, 96], [36, 80, 56]],       // spring
        [[42, 100, 64], [60, 132, 64], [86, 166, 64], [128, 198, 72], [30, 64, 54]],        // summer
        [[150, 66, 42], [206, 106, 46], [238, 152, 58], [252, 202, 98], [92, 42, 42]],      // autumn orange
        [[122, 40, 46], [174, 56, 50], [214, 90, 58], [240, 138, 86], [76, 30, 42]],        // autumn red
        [[158, 118, 44], [212, 168, 52], [242, 210, 74], [252, 240, 140], [98, 72, 42]],    // autumn yellow
        [[98, 68, 50], [128, 90, 60], [156, 114, 72], [180, 138, 88], [62, 44, 42]],        // brown (late)
        [[26, 76, 66], [38, 102, 74], [56, 130, 80], [88, 162, 90], [20, 50, 50]],          // conifer
        [[172, 188, 222], [202, 216, 242], [228, 238, 252], [250, 253, 255], [150, 164, 200]], // snow
        [[216, 128, 166], [242, 168, 198], [252, 206, 224], [255, 238, 245], [40, 84, 54]]  // blossom
    ];
    var NPAL = PALETTES.length;

    // Flowers: [petal, centre]
    var FLOWERS = [
        [[246, 246, 236], [250, 214, 70]],   // 0 white
        [[250, 220, 70], [226, 146, 40]],    // 1 yellow
        [[246, 140, 186], [255, 228, 238]],  // 2 pink
        [[184, 146, 240], [250, 232, 120]],  // 3 lilac
        [[232, 62, 56], [255, 214, 90]],     // 4 red
        [[104, 150, 246], [236, 240, 255]],  // 5 blue
        [[244, 150, 50], [255, 222, 120]]    // 6 orange
    ];
    var FLOWER_SETS = [[0, 2, 3, 1, 0], [4, 1, 0, 5, 4], [3, 6, 1, 3, 6], [0, 0, 0, 0, 0]];
    var STEM = [[48, 106, 50], [70, 140, 54]];

    // ---------------------------------------------------------------------------------------
    // Deterministic hashing (no Math.random)
    function mix32(h) {
        h ^= h >>> 16; h = Math.imul(h, 0x7feb352d);
        h ^= h >>> 15; h = Math.imul(h, 0x846ca68b);
        h ^= h >>> 16;
        return h >>> 0;
    }
    function hash4(a, b, c, d) {
        var h = mix32((a | 0) ^ 0x9e3779b9);
        h = mix32((h ^ Math.imul(b | 0, 0x85ebca6b)) | 0);
        h = mix32((h + Math.imul(c | 0, 0xc2b2ae35)) | 0);
        h = mix32((h ^ Math.imul(d | 0, 0x27d4eb2f)) | 0);
        return h;
    }
    function rnd(a, b, c, d) { return hash4(a, b, c, d) / 4294967296; }

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
    function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }

    // ---------------------------------------------------------------------------------------
    // Environment
    function normEnv(env) {
        env = env || {};
        var s = env.season || {};
        var sp = Math.max(0, num(s.spring, 0)), su = Math.max(0, num(s.summer, 0)),
            au = Math.max(0, num(s.autumn, 0)), wi = Math.max(0, num(s.winter, 0));
        var tot = sp + su + au + wi;
        if (!(tot > 0)) { sp = 0; su = 1; au = 0; wi = 0; tot = 1; }
        var l = env.light || [1, 1, 1];
        return {
            spring: sp / tot, summer: su / tot, autumn: au / tot, winter: wi / tot,
            light: [Math.max(0, num(l[0], 1)), Math.max(0, num(l[1], 1)), Math.max(0, num(l[2], 1))],
            snow: clamp(num(env.snow, 0), 0, 1),
            wind: clamp(num(env.wind, 0), 0, 1),
            // the wind side on screen, ±1 (+1 = right; v2 / missing: right)
            lat: num(env.lateral, 1) < 0 ? -1 : 1,
            seed: num(env.seed, 0) | 0
        };
    }

    // Palette table premultiplied by the light: table[(pal*5+shade)*3 + c]
    function buildTable(light) {
        var t = new Uint8ClampedArray(NPAL * 5 * 3);
        for (var p = 0; p < NPAL; p++)
            for (var s = 0; s < 5; s++)
                for (var c = 0; c < 3; c++)
                    t[(p * 5 + s) * 3 + c] = Math.round(PALETTES[p][s][c] * light[c]);
        return t;
    }

    // ---------------------------------------------------------------------------------------
    // Sprite raster: a local grid whose base point (tree foot) is at (bx, by).
    // v3 adds MX free columns on both sides (room for the crown shear). Per-pixel hashes use
    // x - mx so the pattern is the same as v2's (whose sprites had no such margin).
    var MX = 3;
    function makeSprite(w, h, bx, by) {
        w += MX * 2; bx += MX;
        var n = w * h;
        return { w: w, h: h, bx: bx, by: by, mx: MX,
                 mat: new Uint8Array(n), pal: new Uint8Array(n), shd: new Uint8Array(n) };
    }
    function copySprite(sp) {
        return { w: sp.w, h: sp.h, bx: sp.bx, by: sp.by, mx: sp.mx,
                 mat: new Uint8Array(sp.mat), pal: new Uint8Array(sp.pal), shd: new Uint8Array(sp.shd) };
    }
    function put(sp, x, y, mat, pal, shd) {
        var lx = Math.round(x) + sp.bx, ly = Math.round(y) + sp.by;
        if (lx < 0 || ly < 0 || lx >= sp.w || ly >= sp.h) return;
        var i = ly * sp.w + lx;
        var cur = sp.mat[i];
        // wood never overwrites leaves; thicker wood wins over thinner wood
        if (mat <= M_TRUNK && cur !== M_EMPTY && (cur > M_TRUNK || cur >= mat)) return;
        sp.mat[i] = mat; sp.pal[i] = pal; sp.shd[i] = shd;
    }

    // A branch from (x0,y0) to (x1,y1), width w0 -> w1 (pixels). Thick limbs are drawn as
    // parallel 1-px lines so diagonals stay crisp.
    function drawLimb(sp, x0, y0, x1, y1, w0, w1) {
        var dx = x1 - x0, dy = y1 - y0;
        var steep = Math.abs(dy) >= Math.abs(dx);
        var n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
        for (var i = 0; i <= n; i++) {
            var t = i / n, x = Math.round(x0 + dx * t), y = Math.round(y0 + dy * t);
            var w = Math.round(w0 + (w1 - w0) * t);
            if (w <= 1) { put(sp, x, y, M_TWIG, P_WOOD, 1); continue; }
            var o0 = -Math.floor((w - 1) / 2);
            for (var o = o0; o < o0 + w; o++) {
                if (steep) put(sp, x + o, y, M_BRANCH, P_WOOD, 1);
                else put(sp, x, y + o, M_BRANCH, P_WOOD, 1);
            }
        }
    }

    // Wood shading: lit on the upper-left side, dark on the lower-right side.
    function shadeWood(sp, seed, tid) {
        var w = sp.w, h = sp.h, m = sp.mat;
        function isWood(x, y) {
            if (x < 0 || y < 0 || x >= w || y >= h) return false;
            var v = m[y * w + x]; return v >= M_TWIG && v <= M_TRUNK;
        }
        for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
            var i = y * w + x, v = m[i];
            if (v < M_BRANCH || v > M_TRUNK) continue;
            var lit = !isWood(x - 1, y) || !isWood(x, y - 1);
            var dark = !isWood(x + 1, y) || (v !== M_TRUNK && !isWood(x, y + 1));
            var s = 1;
            if (lit && !dark) s = 2;
            else if (dark && !lit) s = 0;
            if (v === M_TRUNK) {
                if (!isWood(x - 1, y)) s = 2;
                else if (!isWood(x + 1, y)) s = 0;
                else if (!isWood(x - 2, y)) s = 2;
                else s = rnd(seed, tid, (x - sp.mx) * 7 + 1, y * 3 + ((y >> 2) & 1)) < 0.18 ? 0 : 1;
            }
            sp.shd[i] = s;
        }
    }

    // ---------------------------------------------------------------------------------------
    // Tree geometry (season independent)

    // Broadleaf tree: trunk, 3-4 main limbs, forks, twigs, leaf clumps made of small puffs.
    function oakGeometry(seed, tid, h) {
        function R(k) { return rnd(seed, tid, k, 11); }
        var limbs = [], twigs = [], clumps = [];
        var th = h * (0.34 + 0.05 * R(1));
        var lean = (R(2) - 0.5) * h * 0.08;
        var wB = Math.max(3, Math.round(h * 0.062)), wT = Math.max(2, Math.round(wB * 0.6));
        var trunk = { x1: lean, y1: -th, wB: wB, wT: wT };
        var nMain = h >= 60 ? 4 : 3;
        var base = nMain === 4 ? [-58, -22, 18, 54] : [-46, -4, 42];
        var key = 1000;
        // recursive limb: level 0 = main limb, 1 = fork, 2 = twig, 3 = twiglet
        function grow(x, y, ang, len, w, level) {
            var ex = x + Math.sin(ang) * len, ey = y - Math.cos(ang) * len;
            var wEnd = Math.max(1, w - 1);
            if (level >= 2) twigs.push([x, y, ex, ey]);
            else limbs.push([x, y, ex, ey, w, wEnd]);
            if (level === 0) {
                clumps.push({ x: x + (ex - x) * 0.6, y: y + (ey - y) * 0.6 - h * 0.04, r: h * 0.105, id: clumps.length });
            } else if (level === 1) {
                clumps.push({ x: ex, y: ey, r: h * (0.10 + 0.025 * R(key++)), id: clumps.length });
            } else if (level === 2) {
                clumps.push({ x: ex, y: ey + 1, r: h * (0.07 + 0.015 * R(key++)), id: clumps.length });
            }
            if (level >= 3) return;
            var nk = (level === 1 && R(key++) < 0.35) ? 3 : 2;
            for (var c = 0; c < nk; c++) {
                var side = nk === 2 ? (c === 0 ? -1 : 1) : (c - 1);
                var spread = (level === 2 ? 0.6 : 0.42) + 0.25 * R(key++);
                var ca = ang + side * spread + (R(key++) - 0.5) * 0.2;
                ca = ca * 0.85;                                   // tendency to grow upward
                var at = level === 0 ? 0.62 + 0.38 * c / Math.max(1, nk - 1) : 1;
                var fx = x + (ex - x) * at, fy = y + (ey - y) * at;
                var cl = level === 2 ? 2.5 + 2 * R(key++) : len * (0.52 + 0.16 * R(key++));
                grow(fx, fy, ca, cl, wEnd, level + 1);
            }
        }
        for (var j = 0; j < nMain; j++) {
            var a = (base[j] + (R(10 + j) - 0.5) * 18) * Math.PI / 180;
            var outer = Math.abs(base[j]) > 40;
            var sy = outer ? -th * (0.84 + 0.1 * R(16 + j)) : -th;
            var sx = lean * (-sy / th);
            var L = h * (0.25 + 0.06 * R(20 + j));
            grow(sx, sy, a, L, Math.max(2, wT), 0);
        }
        clumps.push({ x: lean + (R(90) - 0.5) * 4, y: -th - h * 0.42, r: h * 0.13, id: clumps.length });
        // crown core: fills the gaps between the limbs
        clumps.push({ x: lean + (R(91) - 0.5) * 6, y: -th - h * 0.2, r: h * 0.15, id: clumps.length });
        clumps.push({ x: lean + (R(92) - 0.5) * 6 - h * 0.12, y: -th - h * 0.12, r: h * 0.12, id: clumps.length });
        clumps.push({ x: lean + (R(93) - 0.5) * 6 + h * 0.12, y: -th - h * 0.14, r: h * 0.12, id: clumps.length });
        // puffs: small discs making each clump (drawn top -> bottom so lower puffs overlap)
        var puffs = [];
        for (var q = 0; q < clumps.length; q++) {
            var cp = clumps[q], np = 4 + Math.floor(R(100 + q) * 3);
            puffs.push({ x: cp.x, y: cp.y, r: Math.max(2.6, cp.r * 0.66), clump: q, id: puffs.length });
            for (var p = 0; p < np; p++) {
                var ang = (p / np) * Math.PI * 2 + R(200 + q * 8 + p) * 0.9;
                var d = cp.r * (0.45 + 0.2 * R(300 + q * 8 + p));
                puffs.push({ x: cp.x + Math.cos(ang) * d, y: cp.y + Math.sin(ang) * d * 0.85,
                             r: Math.max(2.4, cp.r * (0.42 + 0.14 * R(400 + q * 8 + p))), clump: q, id: puffs.length });
            }
        }
        puffs.sort(function (A, B) { return (A.y - B.y) || (A.id - B.id); });
        var x0 = -wB, x1 = wB, y0 = -th;
        for (var u = 0; u < puffs.length; u++) {
            var pf = puffs[u];
            x0 = Math.min(x0, pf.x - pf.r); x1 = Math.max(x1, pf.x + pf.r); y0 = Math.min(y0, pf.y - pf.r);
        }
        for (var v = 0; v < twigs.length; v++) {
            x0 = Math.min(x0, twigs[v][2]); x1 = Math.max(x1, twigs[v][2]); y0 = Math.min(y0, twigs[v][3]);
        }
        return { type: 'oak', h: h, trunk: trunk, th: th, limbs: limbs, twigs: twigs, clumps: clumps, puffs: puffs,
                 left: Math.floor(x0) - 1, right: Math.ceil(x1) + 1, top: Math.floor(y0) - 2,
                 crownTop: y0, crownBottom: -th * 0.8, crownL: x0, crownR: x1 };
    }

    // Conifer: stacked tiers with a toothed lower fringe.
    function pineGeometry(seed, tid, h) {
        function R(k) { return rnd(seed, tid, k, 23); }
        var tb = Math.max(3, Math.round(h * 0.1));
        var halfW = h * (0.24 + 0.04 * R(1));
        var n = h >= 56 ? 5 : 4;
        var canopy = h - tb, tiers = [];
        for (var i = 0; i < n; i++) {
            var yB = -h + canopy * (i + 1) / n + (i === n - 1 ? 0 : 1);
            var tierH = (i === 0) ? canopy / n + 1 : canopy / n * 1.5;
            var yT = (i === 0) ? -h : yB - tierH;
            var hw = halfW * (0.36 + 0.64 * (i + 1) / n);
            tiers.push({ yT: yT, yB: yB, hw: hw, dx: Math.round((R(10 + i) - 0.5) * 1.6), ph: Math.floor(R(20 + i) * 3) });
        }
        var w = Math.max(2, Math.round(h * 0.045));
        return { type: 'pine', h: h, tb: tb, tiers: tiers, trunkW: w,
                 left: -Math.ceil(halfW) - 3, right: Math.ceil(halfW) + 3, top: -h - 2 };
    }

    // ---------------------------------------------------------------------------------------
    // Seasonal state of a tree
    function leafDensity(S) { return S.spring * 0.92 + S.summer + S.autumn * 0.8; }

    // Colour of a leaf puff: thresholds over the leafy seasons only (winter has no leaves of
    // its own); late in autumn, as winter grows, some autumn puffs wither to brown.
    function pickLeafPalette(S, u, auto, wither) {
        var leafy = S.spring + S.summer + S.autumn;
        if (leafy <= 0) return P_BROWN;
        u *= leafy;
        if (u < S.spring) return P_SPRING;
        u -= S.spring;
        if (u < S.summer) return P_SUMMER;
        return wither < S.winter * 0.7 ? P_BROWN : auto;
    }

    function rasterOak(g, seed, tid, S, tree) {
        var pad = 4;
        var w = g.right - g.left + 1 + pad * 2, h = -g.top + pad * 2 + 2;
        var sp = makeSprite(w, h, -g.left + pad, -g.top + pad);
        var i, k;
        // wood
        for (i = 0; i < g.limbs.length; i++) { var L = g.limbs[i]; drawLimb(sp, L[0], L[1], L[2], L[3], L[4], L[5]); }
        for (i = 0; i < g.twigs.length; i++) { var T = g.twigs[i]; drawLimb(sp, T[0], T[1], T[2], T[3], 1, 1); }
        var th = Math.round(g.th);
        for (k = 0; k <= th; k++) {
            var t = k / th, cx = g.trunk.x1 * t * t;
            var half = (g.trunk.wB * (1 - t) + g.trunk.wT * t) / 2 + (k < 2 ? (2 - k) * 0.6 : 0);
            var x0 = Math.round(cx - half), x1 = Math.round(cx + half) - 1;
            if (x1 < x0) x1 = x0;
            for (var x = x0; x <= x1; x++) put(sp, x, -k, M_TRUNK, P_WOOD, 1);
        }
        shadeWood(sp, seed, tid);
        // leaves
        var D = leafDensity(S);
        var autoMain = [P_AUT_OR, P_AUT_RED, P_AUT_YEL][Math.floor(rnd(seed, tid, 1, 77) * 3) % 3];
        var autoAlt = [P_AUT_YEL, P_AUT_OR, P_AUT_RED][Math.floor(rnd(seed, tid, 2, 77) * 3) % 3];
        var cH = Math.max(1, g.crownBottom - g.crownTop), cW = Math.max(1, g.crownR - g.crownL);
        var bloom = tree.blossom * S.spring;
        for (k = 0; k < g.puffs.length; k++) {
            var pf = g.puffs[k];
            var cv = rnd(seed, tid, pf.clump, 501), pv = rnd(seed, tid, pf.id, 502);
            if (0.55 * cv + 0.45 * pv >= D) continue;
            var cu = rnd(seed, tid, pf.clump, 503), pu = rnd(seed, tid, pf.id, 504);
            var auto = rnd(seed, tid, pf.clump, 505) < 0.65 ? autoMain : autoAlt;
            var pal = pickLeafPalette(S, 0.7 * cu + 0.3 * pu, auto, rnd(seed, tid, pf.clump, 506));
            var r = pf.r, ri = Math.ceil(r);
            var pcx = Math.round(pf.x), pcy = Math.round(pf.y);
            for (var oy = -ri; oy <= ri; oy++) for (var ox = -ri; ox <= ri; ox++) {
                var d2 = ox * ox + oy * oy;
                if (d2 > r * r + 0.4) continue;
                var px = pcx + ox, py = pcy + oy;
                var dist = Math.sqrt(d2) / r;
                var nl = (ox * 0.62 + oy * 0.78) / r;
                var cl = g.clumps[pf.clump];
                var nc = ((px - cl.x) * 0.62 + (py - cl.y) * 0.78) / cl.r;
                var gy = (py - g.crownTop) / cH, gx = (px - g.crownL) / cW;
                var dith = (((px & 1) * 2 + (py & 1) * 3) & 3) * 0.02 - 0.03;
                var b = 0.64 - 0.30 * nc - 0.16 * nl - 0.30 * (gy - 0.45) - 0.08 * (gx - 0.5) + dith;
                var s = b > 0.8 ? 3 : (b > 0.58 ? 2 : (b > 0.36 ? 1 : 0));
                if (dist > 0.8 && nl > 0.3 && nc > -0.1) s = 0;
                var ppal = pal;
                if (pal === P_SPRING && s >= 1) {
                    // blossoms in small 2-3 px tufts on a 3x3 grid
                    var bx = Math.floor((px + 300) / 3), by = Math.floor((py + 300) / 3);
                    var ox3 = px + 300 - bx * 3, oy3 = py + 300 - by * 3;
                    var bh = hash4(seed, tid * 977 + bx, by, 61);
                    if ((bh >>> 8) / 16777216 < bloom) {
                        var ax = bh & 1, ay = (bh >>> 1) & 1;
                        if (ox3 === ax && oy3 === ay) { ppal = P_BLOSSOM; s = Math.max(2, s); }
                        else if (((ox3 === ax + 1 && oy3 === ay) || (ox3 === ax && oy3 === ay + 1 && (bh & 4))) && s >= 1) {
                            ppal = P_BLOSSOM; s = Math.max(0, s - 1);
                        }
                    }
                }
                var lx = px + sp.bx, ly = py + sp.by;
                if (lx < 0 || ly < 0 || lx >= sp.w || ly >= sp.h) continue;
                var idx = ly * sp.w + lx;
                sp.mat[idx] = M_LEAF; sp.pal[idx] = ppal; sp.shd[idx] = s;
            }
        }
        fillPockets(sp, 40);
        return sp;
    }

    // Small pockets of scene fully enclosed by the sprite (between leaf clumps, conifer tiers,
    // forking limbs or outline cracks) read as blemishes: fill them with the darkest shade of
    // what walls them in (foliage first, then what an outline wall outlines, then wood, then
    // snow). Larger gaps between clumps are kept.
    // box (optional) = [x0, y0, x1, y1]: a window holding every non-empty pixel with at least
    // one empty ring around them; outside it everything is "outside" anyway (faster, same result).
    function fillPockets(sp, maxN, box, rec) {
        var w = sp.w, h = sp.h, m = sp.mat, n = w * h;
        var bx0 = 0, by0 = 0, bx1 = w - 1, by1 = h - 1;
        if (box) { bx0 = Math.max(0, box[0]); by0 = Math.max(0, box[1]); bx1 = Math.min(w - 1, box[2]); by1 = Math.min(h - 1, box[3]); }
        if (bx1 < bx0 || by1 < by0) return;
        var seen = new Uint8Array(n), stack = new Int32Array((bx1 - bx0 + 1) * (by1 - by0 + 1)), top = 0, i, x, y;
        for (x = bx0; x <= bx1; x++) {
            i = by0 * w + x;
            if (m[i] === M_EMPTY) { seen[i] = 1; stack[top++] = i; }
            i = by1 * w + x;
            if (!seen[i] && m[i] === M_EMPTY) { seen[i] = 1; stack[top++] = i; }
        }
        for (y = by0 + 1; y < by1; y++) {
            i = y * w + bx0;
            if (m[i] === M_EMPTY) { seen[i] = 1; stack[top++] = i; }
            i = y * w + bx1;
            if (!seen[i] && m[i] === M_EMPTY) { seen[i] = 1; stack[top++] = i; }
        }
        // 1) everything reachable from the border through empty pixels is "outside"
        var lo = by0 * w, hi = by1 * w;
        while (top > 0) {
            i = stack[--top]; x = i % w;
            if (x > bx0 && !seen[i - 1] && m[i - 1] === M_EMPTY) { seen[i - 1] = 1; stack[top++] = i - 1; }
            if (x < bx1 && !seen[i + 1] && m[i + 1] === M_EMPTY) { seen[i + 1] = 1; stack[top++] = i + 1; }
            if (i - w >= lo && !seen[i - w] && m[i - w] === M_EMPTY) { seen[i - w] = 1; stack[top++] = i - w; }
            if (i + w < hi + w && !seen[i + w] && m[i + w] === M_EMPTY) { seen[i + w] = 1; stack[top++] = i + w; }
        }
        // 2) each remaining empty component is an enclosed pocket (never touches the border)
        for (var s0 = by0 * w + bx0; s0 <= by1 * w + bx1; s0++) {
            x = s0 % w;
            if (x < bx0 || x > bx1 || seen[s0] || m[s0] !== M_EMPTY) continue;
            pocketAt(sp, s0, maxN, seen, rec);
        }
    }
    // One enclosed empty component found from its first pixel s0 (row-major): v2's visiting
    // order and fill rule. rec (optional) collects the filled components.
    function pocketAt(sp, s0, maxN, seen, rec) {
        var m = sp.mat, w = sp.w, i, comp = [], best = -1, rank = 9, stack = [s0];
        seen[s0] = 1;
        while (stack.length > 0) {
            i = stack.pop(); comp.push(i);
            var nbs = [i - 1, i + 1, i - w, i + w];
            for (var q = 0; q < 4; q++) {
                var j = nbs[q], v = m[j];
                if (v === M_EMPTY) { if (!seen[j]) { seen[j] = 1; stack.push(j); } continue; }
                var r = (v === M_LEAF || v === M_NEEDLE) ? (sp.pal[j] === P_BLOSSOM ? 1 : 0)
                      : (v === M_LINE ? 2 : (v === M_SNOW ? 4 : 3));
                if (r < rank) { rank = r; best = j; }
            }
        }
        if (comp.length > (rank >= 3 ? 3 : maxN) || best < 0) return;  // only tiny pockets between bare wood
        var fm = m[best], fp = sp.pal[best], fs = sp.shd[best];
        if (fm === M_LINE) fm = fp === P_WOOD ? M_BRANCH : (fp === P_PINE ? M_NEEDLE : M_LEAF);  // outline -> what it outlines
        if (fm === M_LEAF || fm === M_NEEDLE) { fs = 0; if (fp === P_BLOSSOM) fp = P_SPRING; }
        else if (fm === M_TRUNK || fm === M_TWIG || fm === M_BRANCH) { fm = M_BRANCH; fs = 0; }
        for (var c = 0; c < comp.length; c++) { i = comp[c]; m[i] = fm; sp.pal[i] = fp; sp.shd[i] = fs; }
        if (rec) rec.push({ px: comp, fm: fm, fp: fp, fs: fs });
    }

    function rasterPine(g, seed, tid, S, snow) {
        var pad = 4;
        var w = g.right - g.left + 1 + pad * 2, h = -g.top + pad * 2 + 2;
        var sp = makeSprite(w, h, -g.left + pad, -g.top + pad);
        var tw = g.trunkW;
        for (var k = 0; k <= g.tb + 3; k++)
            for (var x = -Math.floor(tw / 2); x < -Math.floor(tw / 2) + tw; x++) put(sp, x, -k, M_TRUNK, P_WOOD, 1);
        shadeWood(sp, seed, tid);
        var n = g.tiers.length;
        for (var i = n - 1; i >= 0; i--) {
            var T = g.tiers[i];
            var yT = Math.round(T.yT), yB = Math.round(T.yB);
            for (var y = yT; y <= yB; y++) {
                var ty = (y - yT) / Math.max(1, yB - yT);
                var half = T.hw * Math.pow(ty, i === 0 ? 0.9 : 0.75) + 0.5;
                var xa = Math.round(T.dx * ty - half), xb = Math.round(T.dx * ty + half);
                for (var x2 = xa; x2 <= xb; x2++) {
                    if (y === yB && ((x2 + T.ph + 300) % 3) === 1) continue;
                    if (y === yB - 1 && (x2 === xa || x2 === xb) && ((x2 + T.ph + 300) % 2) === 0) continue;
                    var rel = (x2 - T.dx * ty) / Math.max(1, half);
                    var dith = (((x2 & 1) * 2 + (y & 1) * 3) & 3) * 0.03 - 0.045;
                    var b = 0.62 - 0.44 * rel - 0.3 * (ty - 0.45) + dith;
                    // shadow cast by the tier above onto the top of this one
                    if (i > 0) { var under = (y - (Math.round(g.tiers[i - 1].yB) + 1)); if (under >= 0 && under < 2) b -= 0.3 - under * 0.12; }
                    var s = b > 0.86 ? 3 : (b > 0.56 ? 2 : (b > 0.3 ? 1 : 0));
                    if (y >= yB - 1 && rel > -0.2) s = Math.min(s, 0);
                    var lx = x2 + sp.bx, ly = y + sp.by;
                    if (lx < 0 || ly < 0 || lx >= sp.w || ly >= sp.h) continue;
                    var idx = ly * sp.w + lx;
                    sp.mat[idx] = M_NEEDLE; sp.pal[idx] = P_PINE; sp.shd[idx] = s;
                }
            }
        }
        fillPockets(sp, 40);
        return sp;
    }

    // Crown shear: rows above the crown base yStart move sideways by shear * f, f growing
    // linearly from 0 at yStart to 1 at yTop (v2 applyWind, generalised to both directions).
    function shearRows(sp, shear, yStart, yTop) {
        if (!shear) return;
        var w = sp.w, neg = shear < 0, a = neg ? -shear : shear, M = sp.mat, P = sp.pal, D = sp.shd;
        for (var ly = 0; ly < sp.h; ly++) {
            var y = ly - sp.by;
            if (y >= yStart) continue;
            var f = clamp((yStart - y) / Math.max(1, yStart - yTop), 0, 1);
            var s = Math.min(w, Math.round(a * f));
            if (s <= 0) continue;
            var o = ly * w;
            if (!neg) {                    // memmove, like v2's right-to-left copy loop
                M.copyWithin(o + s, o, o + w - s); P.copyWithin(o + s, o, o + w - s); D.copyWithin(o + s, o, o + w - s);
                M.fill(M_EMPTY, o, o + s);
            } else {
                M.copyWithin(o, o + s, o + w); P.copyWithin(o, o + s, o + w); D.copyWithin(o, o + s, o + w);
                M.fill(M_EMPTY, o + w - s, o + w);
            }
        }
    }

    // Snow lying on every upward-facing surface (first half of v2 snowAndOutline).
    function placeSnow(sp, seed, tid, snow) {
        var w = sp.w, h = sp.h, m = sp.mat, x, y, i, mx = sp.mx;
        if (!(snow > 0.01)) return;
        for (y = 1; y < h; y++) for (x = 0; x < w; x++) {
            i = y * w + x;
            var v = m[i];
            if (v === M_EMPTY || v === M_SNOW || v === M_LINE || v === M_TRUNK || m[i - w] !== M_EMPTY) continue;
            var thick = v >= M_LEAF;
            var p = thick ? snow * 1.3 - 0.05 : (v === M_TWIG ? snow * 1.1 - 0.25 : snow * 1.25 - 0.1);
            var hx = x - mx;
            if (rnd(seed, tid, hx * 13 + 5, y * 29 + 11) >= p) continue;
            m[i - w] = M_SNOW; sp.pal[i - w] = P_SNOW;
            sp.shd[i - w] = rnd(seed, tid, hx, y + 9000) < 0.7 ? 3 : 2;
            if (thick && rnd(seed, tid, hx * 3 + 1, y * 5 + 2) < (v === M_NEEDLE ? snow * 1.3 - 0.25 : (snow - 0.4) * 1.8)) {
                m[i] = M_SNOW; sp.pal[i] = P_SNOW; sp.shd[i] = 1;
            }
        }
    }

    // The dark 1-px outline around trunk and foliage (second half of v2 snowAndOutline).
    // box (optional) = [x0, y0, x1, y1] holding every non-empty pixel plus a 1-px ring.
    var SOLID = new Uint8Array(8);
    SOLID[M_TRUNK] = 1; SOLID[M_LEAF] = 1; SOLID[M_NEEDLE] = 1;
    function outline(sp, box) {
        var w = sp.w, h = sp.h, m = sp.mat, P = sp.pal, D = sp.shd, x, y, i;
        var x0 = 0, y0 = 0, x1 = w - 1, y1 = h - 1;
        if (box) { x0 = Math.max(0, box[0]); y0 = Math.max(0, box[1]); x1 = Math.min(w - 1, box[2]); y1 = Math.min(h - 1, box[3]); }
        for (y = y0; y <= y1; y++) for (x = x0, i = y * w + x0; x <= x1; x++, i++) {
            if (m[i] !== M_EMPTY) continue;
            var src = -1;
            if (x > 0 && SOLID[m[i - 1]]) src = i - 1;
            else if (x < w - 1 && SOLID[m[i + 1]]) src = i + 1;
            else if (y > 0 && SOLID[m[i - w]]) src = i - w;
            else if (y < h - 1 && SOLID[m[i + w]]) src = i + w;
            if (src < 0) continue;
            m[i] = M_LINE; P[i] = P[src]; D[i] = OUT;
        }
    }

    // ---------------------------------------------------------------------------------------
    // Layout (depends on seed, W, H only)
    function computeLayout(seed, W, H) {
        var horizonY = H - 58;
        var trees = [];
        var capTop = Math.round(horizonY * 0.55);     // no tree pixel above this row
        var zoneL = Math.floor(W * 0.3) - 1, zoneR = Math.ceil(W * 0.7);  // free centre: zoneL+1 .. zoneR-1
        var portrait = W < H;
        var groundTop = horizonY + 31, groundBot = H - 3;

        function makeTree(tid, kind, hWant, by) {
            var hMax = Math.max(20, by - capTop - 3);
            var hh = Math.min(hWant, hMax);
            var g = kind === 'pine' ? pineGeometry(seed, tid, hh) : oakGeometry(seed, tid, hh);
            // keep the top under the cap even if the crown grew taller than hh
            var guard = 0;
            while (by + g.top < capTop && guard++ < 6) {
                hh = Math.floor(hh * 0.9);
                g = kind === 'pine' ? pineGeometry(seed, tid, hh) : oakGeometry(seed, tid, hh);
            }
            return g;
        }
        // allowed foot x range for a tree on one side (crown + outline + wind lean outside the
        // centre); at most ~12 % of the crown may leave the screen edge
        function range(g, side) {
            var margin = 3, width = g.right - g.left;
            if (side < 0) return [Math.round(-g.left - width * 0.12), zoneL - g.right - margin];
            return [zoneR - g.left + margin, Math.round(W - 1 - g.right + width * 0.12)];
        }
        // narrow canvases: shrink the tree until it fits beside the free centre
        function fitTree(tid, kind, hWant, by, side) {
            var g = makeTree(tid, kind, hWant, by), rg = range(g, side), guard = 0;
            while (rg[1] < rg[0] && g.h > 24 && guard++ < 8) {
                g = makeTree(tid, kind, Math.floor(g.h * 0.85), by);
                rg = range(g, side);
            }
            return { g: g, rg: rg };
        }
        function fit(x, rg, side) {
            if (rg[1] < rg[0]) return side < 0 ? rg[1] : rg[0];
            return clamp(x, rg[0], rg[1]);
        }
        function push(tid, g, x, by) {
            trees.push({ tid: tid, g: g, x: x, y: by, blossom: 0.15 + 0.45 * rnd(seed, tid, 3, 99) });
        }

        var sides = [-1, 1];
        if (rnd(seed, 1, 2, 3) < 0.5) sides = [1, -1];
        var mainKinds = ['oak', rnd(seed, 4, 5, 6) < 0.4 ? 'pine' : 'oak'];
        for (var si = 0; si < 2; si++) {
            var side = sides[si];
            if (portrait && si === 1 && rnd(seed, 7, 8, 9) < 0.5) continue;
            var tidA = si * 2 + 1, tidB = si * 2 + 2;
            // main tree (front)
            var byA = clamp(groundTop + 9 + Math.floor(rnd(seed, tidA, 2, 2) * 8), groundTop, groundBot);
            var kindA = mainKinds[si];
            var hA = (kindA === 'pine' ? 66 : 74) + Math.floor(rnd(seed, tidA, 4, 4) * 14);
            if (portrait && si === 1) hA = 54 + Math.floor(rnd(seed, tidA, 4, 4) * 10);
            var fa = fitTree(tidA, kindA, hA, byA, side), gA = fa.g, rgA = fa.rg;
            var xA = fit(Math.round(rgA[0] + (rgA[1] - rgA[0]) * rnd(seed, tidA, 5, 5)), rgA, side);
            push(tidA, gA, xA, byA);
            // optional smaller tree further back, beside the main one
            if (portrait || rnd(seed, tidB, 1, 1) >= 0.65) continue;
            var byB = clamp(groundTop + 2 + Math.floor(rnd(seed, tidB, 2, 2) * 4), groundTop, groundBot);
            var kindB = (kindA === 'pine' || rnd(seed, tidB, 3, 3) < 0.45) ? 'oak' : 'pine';
            var gB = makeTree(tidB, kindB, 48 + Math.floor(rnd(seed, tidB, 4, 4) * 14), byB);
            var rgB = range(gB, side);
            if (rgB[1] < rgB[0]) continue;                  // no room for a second tree
            var dist = Math.round(((gA.right - gA.left) + (gB.right - gB.left)) * 0.36);
            var cand = [xA - dist, xA + dist];
            if (rnd(seed, tidB, 6, 6) < 0.5) cand = [cand[1], cand[0]];
            var xB = cand[0];
            if (xB < rgB[0] || xB > rgB[1]) xB = (cand[1] >= rgB[0] && cand[1] <= rgB[1]) ? cand[1] : fit(cand[0], rgB, side);
            if (Math.abs(xB - xA) < dist * 0.6) continue;   // would hide right behind the front tree
            push(tidB, gB, xB, byB);
        }

        // flowers: a few small patches in the grass / ground band
        var flowers = [];
        var fTop = horizonY + 24, fBot = H - 2;
        var nPatch = Math.max(3, Math.round(W / 480 * 10));
        for (var p = 0; p < nPatch; p++) {
            var pcx = rnd(seed, 900, p, 1) * W;
            var pcy = fTop + Math.pow(rnd(seed, 900, p, 2), 0.8) * (fBot - fTop);
            var nf = 2 + Math.floor(rnd(seed, 900, p, 3) * 4);
            for (var f = 0; f < nf; f++) {
                var fx = Math.round(pcx + (rnd(seed, 901, p * 16 + f, 1) - 0.5) * 16);
                var fy = Math.round(pcy + (rnd(seed, 901, p * 16 + f, 2) - 0.5) * 6);
                if (fx < 1 || fx > W - 2) continue;
                fy = clamp(fy, fTop, fBot);
                flowers.push({ x: fx, y: fy, v: rnd(seed, 902, p * 16 + f, 1), c: rnd(seed, 902, p * 16 + f, 2),
                               s: rnd(seed, 902, p * 16 + f, 3), sn: rnd(seed, 902, p * 16 + f, 4) });
            }
        }
        return { horizonY: horizonY, trees: trees, flowers: flowers };
    }

    // ---------------------------------------------------------------------------------------
    // Painting targets. A target is a window (ox, oy, w, h) of the W x H screen backed by an
    // RGBA buffer of w*h pixels: the whole screen (paintGround / paintVegetation), or one tree
    // frame where only already opaque pixels may change (ground items baked into a sprite).
    function screenTarget(buf, W, H) { return { buf: buf, W: W, H: H, ox: 0, oy: 0, w: W, h: H, opq: false }; }
    function tOff(T, x, y) {
        if (x < 0 || y < 0 || x >= T.W || y >= T.H) return -1;
        var lx = x - T.ox, ly = y - T.oy;
        if (lx < 0 || ly < 0 || lx >= T.w || ly >= T.h) return -1;
        var o = (ly * T.w + lx) * 4;
        if (T.opq && T.buf[o + 3] === 0) return -1;
        return o;
    }

    function blitSprite(buf, W, H, sp, ox, oy, table) {
        for (var ly = 0; ly < sp.h; ly++) {
            var y = oy + ly - sp.by;
            if (y < 0 || y >= H) continue;
            for (var lx = 0; lx < sp.w; lx++) {
                var i = ly * sp.w + lx;
                if (sp.mat[i] === M_EMPTY) continue;
                var x = ox + lx - sp.bx;
                if (x < 0 || x >= W) continue;
                var o = (y * W + x) * 4, t = (sp.pal[i] * 5 + sp.shd[i]) * 3;
                buf[o] = table[t]; buf[o + 1] = table[t + 1]; buf[o + 2] = table[t + 2]; buf[o + 3] = 255;
            }
        }
    }

    function groundShadow(T, tr, groundTop) {
        var g = tr.g, buf = T.buf;
        var rx = Math.max(3, (g.right - g.left) * 0.3), cx = tr.x + 2;
        for (var dy = -1; dy <= 1; dy++) {
            var y = tr.y + dy;
            if (y < groundTop || y >= T.H) continue;
            var span = rx * Math.sqrt(1 - (dy * dy) / 4);
            for (var x = Math.round(cx - span); x <= Math.round(cx + span); x++) {
                var o = tOff(T, x, y);
                if (o < 0) continue;
                buf[o] = buf[o] * 0.84; buf[o + 1] = buf[o + 1] * 0.84; buf[o + 2] = buf[o + 2] * 0.88;
            }
        }
    }

    function fallenLeaves(T, tr, S, seed, table, groundTop, snow) {
        var amount = (S.autumn * 0.9 + S.winter * 0.15) * (1 - snow);
        if (amount <= 0.02 || tr.g.type !== 'oak') return;
        var n = 14, span = (tr.g.right - tr.g.left) * 0.45, buf = T.buf;
        for (var k = 0; k < n; k++) {
            if (rnd(seed, tr.tid, k, 601) >= amount) continue;
            var x = Math.round(tr.x + (rnd(seed, tr.tid, k, 602) - 0.4) * span * 2);
            var y = tr.y - 1 + Math.floor(rnd(seed, tr.tid, k, 603) * 4);
            if (y < groundTop) continue;
            if (Math.abs(x - tr.x) <= 3) continue;           // not on the trunk foot
            var o = tOff(T, x, y);
            if (o < 0) continue;
            var pal = [P_AUT_OR, P_AUT_RED, P_AUT_YEL, P_BROWN][Math.floor(rnd(seed, tr.tid, k, 604) * 4) & 3];
            var t = (pal * 5 + 1 + Math.floor(rnd(seed, tr.tid, k, 605) * 2)) * 3;
            buf[o] = table[t]; buf[o + 1] = table[t + 1]; buf[o + 2] = table[t + 2];
        }
    }

    function setPx(T, x, y, col, light) {
        var o = tOff(T, x, y);
        if (o < 0) return;
        var buf = T.buf;
        buf[o] = col[0] * light[0]; buf[o + 1] = col[1] * light[1]; buf[o + 2] = col[2] * light[2]; buf[o + 3] = 255;
    }

    function paintFlower(T, f, S, E, horizonY) {
        var H = T.H;
        var bloom = S.spring * 1.0 + S.summer * 0.7 + S.autumn * 0.22;
        if (f.v >= bloom) return;
        if (f.sn < E.snow * 1.25) return;
        // season of this flower (threshold, so colours switch one flower at a time)
        var u = f.s, set;
        var leafy = S.spring + S.summer + S.autumn;
        u *= leafy;
        if (u < S.spring) set = 0; else if (u < S.spring + S.summer) set = 1; else set = 2;
        var cols = FLOWER_SETS[set];
        var fc = FLOWERS[cols[Math.floor(f.c * cols.length) % cols.length]];
        var depth = (f.y - (horizonY + 24)) / Math.max(1, H - (horizonY + 24));
        var lean = E.wind > 0.55 ? E.lat : 0;     // strong wind: the flower heads lean downwind
        var L = E.light;
        if (depth < 0.3) {
            setPx(T, f.x, f.y, STEM[0], L);
            setPx(T, f.x, f.y - 1, fc[0], L);
        } else if (depth < 0.65) {
            setPx(T, f.x, f.y, STEM[0], L);
            setPx(T, f.x, f.y - 1, STEM[1], L);
            setPx(T, f.x + lean, f.y - 2, fc[0], L);
            if (f.c > 0.5) setPx(T, f.x + lean + 1, f.y - 2, fc[0], L);
        } else {
            setPx(T, f.x, f.y, STEM[0], L);
            setPx(T, f.x, f.y - 1, STEM[1], L);
            setPx(T, f.x - 1, f.y - 1, STEM[1], L);
            setPx(T, f.x + lean, f.y - 2, STEM[0], L);
            setPx(T, f.x + lean - 1, f.y - 3, fc[0], L);
            setPx(T, f.x + lean + 1, f.y - 3, fc[0], L);
            setPx(T, f.x + lean, f.y - 4, fc[0], L);
            setPx(T, f.x + lean, f.y - 3, fc[1], L);
        }
    }

    // ---------------------------------------------------------------------------------------
    // Caches (shared by all screens, bounded, keyed by every input). Season and snow are
    // quantised so cached rasters stay exact; they change over days / minutes. Light is not
    // quantised: colouring a cached raster is cheap.
    var layoutCache = {}, layoutCount = 0, rasterCache = {}, rasterCount = 0,
        setCache = {}, setCount = 0, outCache = {}, outCount = 0;
    function clearCaches() {
        layoutCache = {}; layoutCount = 0; rasterCache = {}; rasterCount = 0;
        setCache = {}; setCount = 0; outCache = {}; outCount = 0;
    }
    function q(v, n) { return Math.round(v * n) / n; }
    function seasonQ(E) { return { spring: q(E.spring, 50), summer: q(E.summer, 50), autumn: q(E.autumn, 50), winter: q(E.winter, 50) }; }
    function cachedLayout(seed, W, H) {
        var k = seed + '|' + W + '|' + H;
        var lay = layoutCache[k];
        if (lay) return lay;
        if (layoutCount >= 16) { layoutCache = {}; layoutCount = 0; }
        lay = layoutCache[k] = computeLayout(seed, W, H); layoutCount++;
        return lay;
    }
    // crown raster before snow (depends on the season only)
    function baseRaster(set, tr) {
        var S = set.S;
        var k = [set.seed, set.W, set.H, tr.tid, S.spring, S.summer, S.autumn, S.winter].join('|');
        var sp = rasterCache[k];
        if (sp) return sp;
        sp = tr.g.type === 'pine' ? rasterPine(tr.g, set.seed, tr.tid, S, 0) : rasterOak(tr.g, set.seed, tr.tid, S, tr);
        if (rasterCount >= 64) { rasterCache = {}; rasterCount = 0; }
        rasterCache[k] = sp; rasterCount++;
        return sp;
    }
    // A "set" = every tree of one (seed, W, H, season, snow): layout, draw order, frames.
    function getSet(seed, W, H, S, snow) {
        var key = [seed, W, H, S.spring, S.summer, S.autumn, S.winter, snow].join('|');
        var set = setCache[key];
        if (set) return set;
        var lay = cachedLayout(seed, W, H), k;
        set = { key: key, seed: seed, W: W, H: H, S: S, snow: snow, lay: lay, entries: [], items: [], order: [], posOf: [],
                fills: {}, cTop: H, cBot: 0, groundTop: lay.horizonY + 31 };
        for (k = 0; k < lay.trees.length; k++) {
            var tr = lay.trees[k];
            set.entries.push({ tr: tr, snowy: null, frames: {} });
            set.items.push({ y: tr.y, k: k, n: k });
            set.cTop = Math.min(set.cTop, tr.y + tr.g.top - 2);
            set.cBot = Math.max(set.cBot, tr.y - 3);
        }
        for (k = 0; k < lay.flowers.length; k++) set.items.push({ y: lay.flowers[k].y, f: lay.flowers[k], n: 1000 + k });
        // draw back to front: items sorted by their foot row (as v2)
        set.items.sort(function (a, b) { return (a.y - b.y) || (a.n - b.n); });
        for (k = 0; k < set.items.length; k++) if (!set.items[k].f) { set.posOf[set.items[k].k] = k; set.order.push(set.items[k].k); }
        if (setCount >= 6) { setCache = {}; setCount = 0; }
        setCache[key] = set; setCount++;
        return set;
    }
    function contentBox(sp) {
        var w = sp.w, h = sp.h, m = sp.mat, x0 = w, y0 = h, x1 = -1, y1 = -1;
        for (var y = 0; y < h; y++) for (var x = 0, i = y * w; x < w; x++, i++) {
            if (m[i] === M_EMPTY) continue;
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        return x1 < 0 ? [0, 0, -1, -1] : [x0, y0, x1, y1];
    }
    // One frame of tree k at a crown shear (px at the top; any real number, v2 used 2*wind).
    var FULL_FRAMES = false;                       // tests: force the reference pipeline
    function frameOf(set, k, shear) {
        var e = set.entries[k], fk = '' + shear;
        var f = e.frames[fk];
        if (f) return f;
        var g = e.tr.g;
        if (!e.snowy) {
            e.snowy = copySprite(baseRaster(set, e.tr));
            placeSnow(e.snowy, set.seed, e.tr.tid, set.snow);
            e.bb = contentBox(e.snowy);
            e.yStart = g.type === 'pine' ? -g.tb : -g.th;
            e.yTop = g.type === 'pine' ? -g.h : g.top;
        }
        if (FULL_FRAMES) f = fullFrame(e, shear);
        else {
            if (!e.o0) {                           // shear 0, keeping the outlined raster and its pockets
                e.o0 = copySprite(e.snowy);
                outline(e.o0, outlineBox(e.bb, 0));
                f = copySprite(e.o0);
                e.comps0 = [];
                fillPockets(f, 12, pocketBox(e.bb, 0), e.comps0);
                e.frames['0'] = f;
            }
            f = shear === 0 ? e.frames['0'] : shearedFrame(e, shear);
        }
        e.frames[fk] = f;
        return f;
    }
    // work only around the content: sheared box + outline ring (+ one empty ring for pockets)
    function outlineBox(bb, shear) { var a = Math.ceil(Math.abs(shear)); return [bb[0] - a - 1, bb[1] - 1, bb[2] + a + 1, bb[3] + 1]; }
    function pocketBox(bb, shear) { var a = Math.ceil(Math.abs(shear)); return [bb[0] - a - 2, bb[1] - 2, bb[2] + a + 2, bb[3] + 2]; }
    // reference pipeline: crown raster -> snow -> shear -> outline -> pocket filling
    function fullFrame(e, shear) {
        var f = copySprite(e.snowy);
        shearRows(f, shear, e.yStart, e.yTop);
        outline(f, outlineBox(e.bb, shear));
        fillPockets(f, 12, pocketBox(e.bb, shear));
        return f;
    }
    // Same result as fullFrame, cheaper: a row whose neighbourhood (2 rows up and down) moves
    // by one common offset keeps the outline and the pockets of frame 0 shifted; only the rows
    // around the steps of the shear are outlined again and searched for pockets.
    function shearedFrame(e, shear) {
        var o0 = e.o0, sn = e.snowy, w = o0.w, h = o0.h, n = w * h, ly, x, i, j, d;
        var neg = shear < 0, a = neg ? -shear : shear, sh = new Int32Array(h), any = false;
        for (ly = 0; ly < h; ly++) {
            var y = ly - o0.by;
            if (y >= e.yStart) continue;
            var fr = clamp((e.yStart - y) / Math.max(1, e.yStart - e.yTop), 0, 1);
            d = Math.min(w, Math.round(a * fr));
            sh[ly] = neg ? -d : d;
            if (d) any = true;
        }
        if (!any) return e.frames['0'];
        var dirty = new Uint8Array(h);
        for (ly = 0; ly < h; ly++)
            for (d = -2; d <= 2; d++) { j = clamp(ly + d, 0, h - 1); if (sh[j] !== sh[ly]) { dirty[ly] = 1; break; } }
        var f = { w: w, h: h, bx: o0.bx, by: o0.by, mx: o0.mx, mat: new Uint8Array(n), pal: new Uint8Array(n), shd: new Uint8Array(n) };
        var M = f.mat, P = f.pal, D = f.shd;
        for (ly = 0; ly < h; ly++) {
            var src = dirty[ly] ? sn : o0, o = ly * w;
            d = sh[ly];
            if (d >= w || -d >= w) continue;
            if (d >= 0) {
                M.set(src.mat.subarray(o, o + w - d), o + d); P.set(src.pal.subarray(o, o + w - d), o + d); D.set(src.shd.subarray(o, o + w - d), o + d);
            } else {
                M.set(src.mat.subarray(o - d, o + w), o); P.set(src.pal.subarray(o - d, o + w), o); D.set(src.shd.subarray(o - d, o + w), o);
            }
        }
        var ob = outlineBox(e.bb, shear), x0 = Math.max(0, ob[0]), x1 = Math.min(w - 1, ob[2]);
        // outline of the re-copied rows (the outline only depends on the solid pixels around)
        for (ly = 0; ly < h; ly++) {
            if (!dirty[ly]) continue;
            for (x = x0, i = ly * w + x0; x <= x1; x++, i++) {
                if (M[i] !== M_EMPTY) continue;
                var s2 = -1;
                if (x > 0 && SOLID[M[i - 1]]) s2 = i - 1;
                else if (x < w - 1 && SOLID[M[i + 1]]) s2 = i + 1;
                else if (ly > 0 && SOLID[M[i - w]]) s2 = i - w;
                else if (ly < h - 1 && SOLID[M[i + w]]) s2 = i + w;
                if (s2 < 0) continue;
                M[i] = M_LINE; P[i] = P[s2]; D[i] = OUT;
            }
        }
        // frame-0 pockets lying in unchanged rows stay pockets (same walls, same fill)
        // rowSame[ly] = 1: the final row is frame 0's final row moved by sh[ly]
        var C = e.comps0, c, q, rowSame = new Uint8Array(h);
        for (ly = 0; ly < h; ly++) rowSame[ly] = dirty[ly] ? 0 : 1;
        for (c = 0; c < C.length; c++) {
            var px = C[c].px, ok = true, rd = sh[Math.floor(px[0] / w)];
            for (q = 0; q < px.length && ok; q++) { ly = Math.floor(px[q] / w); if (dirty[ly] || sh[ly] !== rd) ok = false; }
            if (!ok) { for (q = 0; q < px.length; q++) rowSame[Math.floor(px[q] / w)] = 0; continue; }
            for (q = 0; q < px.length; q++) { i = px[q] + rd; M[i] = C[c].fm; P[i] = C[c].fp; D[i] = C[c].fs; }
        }
        // components touching the re-copied rows: bounded search (pockets are <= 12 px)
        var seen = new Uint8Array(n), stk = [], vis = [];   // seen: 1 visiting, 2 large/open, 3 small closed
        for (ly = 0; ly < h; ly++) {
            if (!dirty[ly]) continue;
            for (x = x0, i = ly * w + x0; x <= x1; x++, i++) {
                if (M[i] !== M_EMPTY || seen[i]) continue;
                var big = false, mn = i;
                stk.length = 0; vis.length = 0;
                seen[i] = 1; stk.push(i); vis.push(i);
                while (stk.length && !big) {
                    var p = stk.pop(), pxx = p % w, pyy = (p - pxx) / w;
                    if (pxx === 0 || pxx === w - 1 || pyy === 0 || pyy === h - 1) { big = true; break; }
                    var nb = [p - 1, p + 1, p - w, p + w];
                    for (q = 0; q < 4; q++) {
                        j = nb[q];
                        if (M[j] !== M_EMPTY) continue;
                        if (seen[j] === 2) { big = true; break; }
                        if (seen[j]) continue;
                        seen[j] = 1; stk.push(j); vis.push(j);
                        if (j < mn) mn = j;
                        if (vis.length > 12) { big = true; break; }
                    }
                }
                if (big) { for (q = 0; q < vis.length; q++) seen[vis[q]] = 2; continue; }
                for (q = 0; q < vis.length; q++) seen[vis[q]] = 0;
                pocketAt(f, mn, 12, seen, null);        // marks exactly `vis` again
                for (q = 0; q < vis.length; q++) { seen[vis[q]] = 3; rowSame[Math.floor(vis[q] / w)] = 0; }
            }
        }
        f.sh = sh; f.rowSame = rowSame;
        return f;
    }
    // v2 filled the small pockets of scene walled in by two overlapping crowns by reading the
    // finished scene. Here the same pockets are found from the tree rasters alone (same mask
    // values, same flood fill and visiting order), so they can be baked into a sprite.
    // mask: 0 = no tree, 255 = wood/snow, else 1 + foliage palette.
    function maskVal(mt, pal) { return (mt === M_LEAF || mt === M_NEEDLE || (mt === M_LINE && pal !== P_WOOD)) ? 1 + pal : 255; }
    function crossFills(set, shears) {
        var key = shears.join(',');
        var cf = set.fills[key];
        if (cf) return cf;
        var trees = set.lay.trees, nT = trees.length, W = set.W, H = set.H, k, j, r;
        cf = { list: [], per: [], orphans: 0 };
        for (k = 0; k < nT; k++) cf.per.push([]);
        set.fills[key] = cf;
        if (nT < 2) return cf;
        var y0 = Math.max(0, set.cTop), y1 = Math.min(H - 1, set.cBot);
        if (y1 - y0 < 2) return cf;
        var fr = [], rects = [], live = [];
        for (k = 0; k < nT; k++) {
            var f = frameOf(set, k, shears[k]);
            var rx = trees[k].x - f.bx, ry = trees[k].y - f.by;
            r = { k: k, x0: rx, y0: ry, x1: rx + f.w - 1, y1: ry + f.h - 1, cx0: Math.max(0, rx), cx1: Math.min(W - 1, rx + f.w - 1) };
            fr.push(f); rects.push(r);
            if (r.cx1 >= r.cx0 && r.y1 >= y0 && r.y0 <= y1) live.push(r);
        }
        // A pocket walled in by two crowns (<= 12 px, touching both) lies within 13 px of both
        // sprite rectangles: flood only windows around each pair's (expanded) intersection.
        // Any component enclosed in such a window is a full component of the screen-wide v2
        // mask, and every v2 cross-crown pocket is enclosed in its pair's window, so the result
        // is the same as v2's full-width pass. Overlapping windows are merged.
        var EXP = 16, wins = [], i2, j2;
        for (i2 = 0; i2 < live.length; i2++) for (j2 = i2 + 1; j2 < live.length; j2++) {
            var A = live[i2], B = live[j2];
            var wx0 = Math.max(A.x0, B.x0) - EXP, wx1 = Math.min(A.x1, B.x1) + EXP;
            var wy0 = Math.max(A.y0, B.y0) - EXP, wy1 = Math.min(A.y1, B.y1) + EXP;
            wx0 = Math.max(0, wx0); wx1 = Math.min(W - 1, wx1); wy0 = Math.max(y0, wy0); wy1 = Math.min(y1, wy1);
            if (wx1 - wx0 < 2 || wy1 - wy0 < 2) continue;
            wins.push([wx0, wy0, wx1, wy1]);
        }
        for (var merged = true; merged;) {
            merged = false;
            for (i2 = 0; i2 < wins.length && !merged; i2++) for (j2 = i2 + 1; j2 < wins.length && !merged; j2++) {
                var P1 = wins[i2], P2 = wins[j2];
                if (P1[0] > P2[2] + 1 || P2[0] > P1[2] + 1 || P1[1] > P2[3] + 1 || P2[1] > P1[3] + 1) continue;
                wins[i2] = [Math.min(P1[0], P2[0]), Math.min(P1[1], P2[1]), Math.max(P1[2], P2[2]), Math.max(P1[3], P2[3])];
                wins.splice(j2, 1); merged = true;
            }
        }
        wins.sort(function (a, b) { return (a[1] - b[1]) || (a[0] - b[0]); });
        for (var gi = 0; gi < wins.length; gi++) {
            var G = { x0: wins[gi][0], x1: wins[gi][2] }, wy = wins[gi][1], rh = wins[gi][3] - wy + 1;
            var gw = G.x1 - G.x0 + 1, n = gw * rh, mask = new Uint8Array(n), oi, lx, ly, x, y, i;
            for (oi = 0; oi < set.order.length; oi++) {
                k = set.order[oi];
                var F = fr[k], R = rects[k];
                if (R.x1 < G.x0 || R.x0 > G.x1 || R.y1 < wy || R.y0 > wy + rh - 1) continue;
                for (ly = Math.max(0, wy - R.y0); ly < F.h; ly++) {
                    y = R.y0 + ly;
                    if (y > wy + rh - 1) break;
                    for (lx = Math.max(0, G.x0 - R.x0); lx < F.w; lx++) {
                        x = R.x0 + lx;
                        if (x > G.x1) break;
                        i = ly * F.w + lx;
                        if (F.mat[i] === M_EMPTY) continue;
                        mask[(y - wy) * gw + x - G.x0] = maskVal(F.mat[i], F.pal[i]);
                    }
                }
            }
            var seen = new Uint8Array(n), stack = new Int32Array(n), top = 0;
            for (i = 0; i < n; i++) {
                x = i % gw; y = (i - x) / gw;
                if ((x === 0 || y === 0 || x === gw - 1 || y === rh - 1) && mask[i] === 0) { seen[i] = 1; stack[top++] = i; }
            }
            while (top > 0) {
                i = stack[--top]; x = i % gw;
                if (x > 0 && !seen[i - 1] && mask[i - 1] === 0) { seen[i - 1] = 1; stack[top++] = i - 1; }
                if (x < gw - 1 && !seen[i + 1] && mask[i + 1] === 0) { seen[i + 1] = 1; stack[top++] = i + 1; }
                if (i >= gw && !seen[i - gw] && mask[i - gw] === 0) { seen[i - gw] = 1; stack[top++] = i - gw; }
                if (i < n - gw && !seen[i + gw] && mask[i + gw] === 0) { seen[i + gw] = 1; stack[top++] = i + gw; }
            }
            for (var s0 = 0; s0 < n; s0++) {
                if (seen[s0] || mask[s0] !== 0) continue;
                var comp = [], pal = -1;
                seen[s0] = 1; stack[0] = s0; top = 1;
                while (top > 0) {
                    i = stack[--top]; comp.push(i);
                    var nbs = [i - 1, i + 1, i - gw, i + gw];
                    for (var qn = 0; qn < 4; qn++) {
                        j = nbs[qn];
                        var v = mask[j];
                        if (v === 0) { if (!seen[j]) { seen[j] = 1; stack[top++] = j; } }
                        else if (v !== 255 && (pal < 0 || pal === P_BLOSSOM)) pal = v - 1;
                    }
                }
                if (pal < 0 && comp.length <= 3) pal = P_WOOD;      // tiny gap between bare branches
                if (comp.length > 12 || pal < 0) continue;
                if (pal === P_BLOSSOM) pal = P_SPRING;
                for (var c = 0; c < comp.length; c++) {
                    i = comp[c];
                    mask[i] = pal === P_WOOD ? 255 : 1 + pal;
                    x = G.x0 + i % gw; y = wy + Math.floor(i / gw);
                    cf.list.push(x, y, pal);
                    // owner: the front-most tree whose sprite rectangle holds the pixel
                    var own = -1;
                    for (oi = set.order.length - 1; oi >= 0 && own < 0; oi--) {
                        R = rects[set.order[oi]];
                        if (x >= R.x0 && x <= R.x1 && y >= R.y0 && y <= R.y1) own = set.order[oi];
                    }
                    if (own < 0) { cf.orphans++; continue; }
                    cf.per[own].push(x - rects[own].x0, y - rects[own].y0, pal);
                }
            }
        }
        return cf;
    }

    // v2 drawing loop. shear === null: ground items only (no trees, no pocket fills).
    function drawItems(set, T, S, E, table, shear) {
        var lay = set.lay, items = set.items, k;
        for (k = 0; k < items.length; k++) {
            var it = items[k];
            if (it.f) { paintFlower(T, it.f, S, E, lay.horizonY); continue; }
            var tr = lay.trees[it.k];
            groundShadow(T, tr, set.groundTop);
            if (shear !== null) blitSprite(T.buf, T.W, T.H, frameOf(set, it.k, shear), tr.x, tr.y, table);
            fallenLeaves(T, tr, S, E.seed, table, set.groundTop, E.snow);
        }
        if (shear === null || lay.trees.length < 2) return;
        var shs = [];
        for (k = 0; k < lay.trees.length; k++) shs.push(shear);
        var L = crossFills(set, shs).list, buf = T.buf;
        for (k = 0; k < L.length; k += 3) {
            var o = (L[k + 1] * T.W + L[k]) * 4, t = L[k + 2] * 5 * 3;
            buf[o] = table[t]; buf[o + 1] = table[t + 1]; buf[o + 2] = table[t + 2]; buf[o + 3] = 255;
        }
    }

    function prep(W, H, env) {
        var E = normEnv(env);
        E.snow = q(E.snow, 40); E.wind = q(E.wind, 20);
        var S = seasonQ(E);
        return { E: E, S: S, set: getSet(E.seed, W, H, S, E.snow) };
    }

    // v2 static lean: 2*wind px to the right; toward the wind side sign(env.lateral) (default right).
    function staticShear(E) {
        if (E.wind <= 0.05) return 0;
        var s = E.wind * 2;
        return E.lat < 0 ? -s : s;
    }

    function paint(buf, W, H, env) {
        W = W | 0; H = H | 0;
        if (!buf || W <= 0 || H <= 0 || buf.length < W * H * 4) return;
        var P = prep(W, H, env);
        drawItems(P.set, screenTarget(buf, W, H), P.S, P.E, buildTable(P.E.light), staticShear(P.E));
    }

    function paintGround(buf, W, H, env) {
        W = W | 0; H = H | 0;
        if (!buf || W <= 0 || H <= 0 || buf.length < W * H * 4) return;
        var P = prep(W, H, env);
        drawItems(P.set, screenTarget(buf, W, H), P.S, P.E, buildTable(P.E.light), null);
    }

    // ---------------------------------------------------------------------------------------
    // Tree sprites for the animated layer
    var GLOBAL_SHEARS = [0, 1, -1, 2, -2, 3, -3];
    function pineShear(s) { return s < 0 ? -Math.round(-s * 2 / 3) : Math.round(s * 2 / 3); }

    // Ground items that v2 paints AFTER tree k (its fallen leaves, flowers in front of it,
    // shadows and leaves of the trees in front) land on its opaque pixels: bake them in.
    function overlayLater(set, k, T, S, E, table) {
        var lay = set.lay, items = set.items, p = set.posOf[k];
        fallenLeaves(T, lay.trees[k], S, E.seed, table, set.groundTop, E.snow);
        for (var j = p + 1; j < items.length; j++) {
            var it = items[j];
            if (it.f) { paintFlower(T, it.f, S, E, lay.horizonY); continue; }
            var tr = lay.trees[it.k];
            groundShadow(T, tr, set.groundTop);
            fallenLeaves(T, tr, S, E.seed, table, set.groundTop, E.snow);
        }
    }

    // Light-independent part of the sprites of a set (cached on the set): trimmed boxes and,
    // per frame, the list of opaque pixels with their palette entry, plus the pocket fills.
    function spriteShapes(set) {
        if (set.shapes) return set.shapes;
        var lay = set.lay, trees = lay.trees, nT = trees.length, k, j, i, x, y;
        // pocket fills between crowns, computed with every tree at the same global shear
        var fillsFor = [];
        for (k = 0; k < nT; k++) fillsFor.push({});
        for (j = 0; j < GLOBAL_SHEARS.length && nT > 1; j++) {
            var shs = [];
            for (k = 0; k < nT; k++) shs.push(trees[k].g.type === 'pine' ? pineShear(GLOBAL_SHEARS[j]) : GLOBAL_SHEARS[j]);
            var cf = crossFills(set, shs);
            for (k = 0; k < nT; k++) if (!fillsFor[k][shs[k]]) fillsFor[k][shs[k]] = cf.per[k];
        }
        var shapes = [];
        for (var oi = 0; oi < set.order.length; oi++) {
            k = set.order[oi];
            var tr = trees[k], g = tr.g, pine = g.type === 'pine', M = pine ? 2 : 3;
            var shears = [], fr = [], fl = [], f = null;
            for (j = -M; j <= M; j++) {
                shears.push(j);
                fr.push(f = frameOf(set, k, j));
                fl.push(fillsFor[k][j] || []);
            }
            // union of the opaque pixels of every frame: the content box of the snowy raster,
            // widened by the shear and the outline, plus the pocket fills between crowns
            var bb = set.entries[k].bb, fw = f.w;
            var x0 = Math.max(0, bb[0] - M - 1), x1 = Math.min(fw - 1, bb[2] + M + 1), y0 = Math.max(0, bb[1] - 1), y1 = Math.min(f.h - 1, bb[3] + 1);
            for (j = 0; j < fl.length; j++) {
                var L = fl[j];
                for (i = 0; i < L.length; i += 3) { x0 = Math.min(x0, L[i]); x1 = Math.max(x1, L[i]); y0 = Math.min(y0, L[i + 1]); y1 = Math.max(y1, L[i + 1]); }
            }
            if (x1 < x0 || y1 < y0) continue;
            var w = x1 - x0 + 1, h = y1 - y0 + 1, lists = [];
            var tpos = new Int32Array(w * h), tcol = new Uint8Array(w * h);
            var f0 = fr[M], P0 = null, C0 = null, rs0 = new Int32Array(h + 1);
            for (var jj = 0; jj < fr.length; jj++) {
                j = jj === 0 ? M : (jj <= M ? jj - 1 : jj);          // frame 0 first: the others reuse its rows
                var F = fr[j], c = 0, Fm = F.mat, Fp = F.pal, Fs = F.shd;
                var reuse = P0 !== null && (F === f0 || F.rowSame);
                for (y = y0; y <= y1; y++) {
                    var rowo = (y - y0) * w - x0;
                    if (P0 === null) rs0[y - y0] = c;
                    if (reuse && (F === f0 || F.rowSame[y])) {      // frame 0's row, moved
                        var dsh = F === f0 ? 0 : F.sh[y];
                        for (i = rs0[y - y0]; i < rs0[y - y0 + 1]; i++) { tpos[c] = P0[i] + dsh; tcol[c] = C0[i]; c++; }
                        continue;
                    }
                    for (x = x0, i = y * fw + x0; x <= x1; x++, i++) {
                        if (Fm[i] === M_EMPTY) continue;
                        tpos[c] = rowo + x; tcol[c] = Fp[i] * 5 + Fs[i]; c++;
                    }
                }
                if (P0 === null) rs0[h] = c;
                var Lf = fl[j], fpos = new Int32Array(Lf.length / 3), fcol = new Uint8Array(Lf.length / 3);
                for (i = 0; i < Lf.length; i += 3) { fpos[i / 3] = (Lf[i + 1] - y0) * w + Lf[i] - x0; fcol[i / 3] = Lf[i + 2] * 5; }
                lists[j] = { pos: tpos.slice(0, c), col: tcol.slice(0, c), fpos: fpos, fcol: fcol };
                if (P0 === null) { P0 = lists[j].pos; C0 = lists[j].col; }
            }
            var cx0, cx1, cy0, cy1;
            if (pine) { cx0 = g.left + 3; cx1 = g.right - 3; cy0 = -g.h; cy1 = -g.tb; }
            else { cx0 = g.crownL; cx1 = g.crownR; cy0 = g.crownTop; cy1 = g.crownBottom; }
            cx0 = Math.floor(tr.x + cx0); cx1 = Math.ceil(tr.x + cx1); cy0 = Math.floor(tr.y + cy0); cy1 = Math.ceil(tr.y + cy1);
            shapes.push({ k: k, tr: tr, x: tr.x - f.bx + x0, y: tr.y - f.by + y0, w: w, h: h, lists: lists, shears: shears, zero: M,
                          pine: pine, crown: { x: cx0, y: cy0, w: cx1 - cx0 + 1, h: cy1 - cy0 + 1 } });
        }
        set.shapes = shapes;
        return shapes;
    }

    var LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
    function buildSprites(set, S, E, key) {
        var shapes = spriteShapes(set), table = buildTable(E.light), n5 = NPAL * 5, i, j;
        var ctab = new Uint32Array(n5);
        for (i = 0; i < n5; i++) ctab[i] = ((255 << 24) | (table[i * 3 + 2] << 16) | (table[i * 3 + 1] << 8) | table[i * 3]) >>> 0;
        var res = [];
        for (var si = 0; si < shapes.length; si++) {
            var sh = shapes[si], frames = [];
            for (j = 0; j < sh.lists.length; j++) {
                var Lj = sh.lists[j], rgba = new Uint8ClampedArray(sh.w * sh.h * 4), pos = Lj.pos, col = Lj.col, t, o;
                if (LITTLE_ENDIAN) {
                    var u32 = new Uint32Array(rgba.buffer);
                    for (i = 0; i < pos.length; i++) u32[pos[i]] = ctab[col[i]];
                } else {
                    for (i = 0; i < pos.length; i++) {
                        o = pos[i] * 4; t = col[i] * 3;
                        rgba[o] = table[t]; rgba[o + 1] = table[t + 1]; rgba[o + 2] = table[t + 2]; rgba[o + 3] = 255;
                    }
                }
                overlayLater(set, sh.k, { buf: rgba, W: set.W, H: set.H, ox: sh.x, oy: sh.y, w: sh.w, h: sh.h, opq: true }, S, E, table);
                for (i = 0; i < Lj.fpos.length; i++) {
                    o = Lj.fpos[i] * 4; t = Lj.fcol[i] * 3;
                    rgba[o] = table[t]; rgba[o + 1] = table[t + 1]; rgba[o + 2] = table[t + 2]; rgba[o + 3] = 255;
                }
                frames.push(rgba);
            }
            var tr = sh.tr;
            res.push({ x: sh.x, y: sh.y, w: sh.w, h: sh.h, frames: frames, shears: sh.shears, zero: sh.zero,
                       kind: tr.g.type, tid: tr.tid, index: sh.k, stiff: sh.pine ? 2 / 3 : 1, foot: { x: tr.x, y: tr.y },
                       crown: { x: sh.crown.x, y: sh.crown.y, w: sh.crown.w, h: sh.crown.h }, key: key + '|' + tr.tid });
        }
        return res;
    }

    function treeSprites(W, H, env) {
        W = W | 0; H = H | 0;
        if (W <= 0 || H <= 0) return [];
        var P = prep(W, H, env), E = P.E;
        var key = P.set.key + '|' + E.light.join(',') + '|' + (E.wind > 0.55 ? E.lat : 0);
        var out = outCache[key];
        if (out) return out;
        out = buildSprites(P.set, P.S, E, key);
        if (outCount >= 4) { outCache = {}; outCount = 0; }
        outCache[key] = out; outCount++;
        return out;
    }

    // ---------------------------------------------------------------------------------------
    // Sway: which frame to show at time tSec. Pure function of its arguments.
    function vnoise(t, salt) {                     // smooth value noise in 0..1, knots at integers
        var i = Math.floor(t), f = t - i;
        var a = rnd(salt, i, 7, 3), b = rnd(salt, i + 1, 7, 3);
        var u = f * f * (3 - 2 * f);
        return a + (b - a) * u;
    }
    function swayFrame(tree, tSec, wind, lateral, gust, temp, index) {
        if (!tree || !tree.shears || !tree.shears.length) return 0;
        var sh = tree.shears, lo = sh[0], hi = sh[sh.length - 1];
        var zero = clamp(-lo, 0, sh.length - 1) | 0;
        var w = clamp(num(wind, 0), 0, 1);
        if (!(w > 0)) return zero;
        // only the side of `lateral` counts (±1); the amplitude comes from the wind strength
        var lv = num(lateral, 0), lat = lv > 0 ? 1 : (lv < 0 ? -1 : 0);
        var t = num(tSec, 0), gu = clamp(num(gust, 0), 0, 1), tc = num(temp, 10);
        var id = ((num(index, 0) | 0) * 7919 + (num(tree.tid, 0) | 0)) | 0;
        var stiff = clamp(num(tree.stiff, 1), 0, 1);
        var on = clamp(w / 0.1, 0, 1);            // motion fades in from calm air (0 wind -> shear 0)
        var ph = rnd(id, 1, 2, 31);
        // gusts: one smooth envelope for the scene, reaching the downwind trees a bit later
        var fx = tree.foot ? num(tree.foot.x, 0) : 0;
        var g = vnoise(t / 2.8 - lat * fx / 90, 4242);
        g = g * g;                                 // short gusts, longer lulls
        var gf = 1 + gu * (1.4 * g - 0.5);         // amplitude factor 1 (steady) .. 0.5-1.9 (gusty)
        var mean = lat * w * 2 * (1 + 0.6 * gu * (g - 0.3));
        var period = (2.4 + 1.0 * rnd(id, 3, 4, 31)) / (0.8 + 0.7 * w);
        var a = 2 * Math.PI * (t / period + ph);
        var osc = 0.8 * Math.sin(a) + 0.2 * Math.sin(2.3 * a + 6.2832 * ph);
        var d = (mean + osc * (0.5 + 2 * w) * on * gf) * stiff;
        var s = d < 0 ? -Math.round(-d) : Math.round(d);
        // icy cold: bursts of a fast 1-px shiver
        if (tc < 0) {
            var k = clamp(-tc / 6, 0, 1) * on;
            if (vnoise(t / 1.3 + ph * 17, 977 + id) < 0.1 + 0.4 * k) {
                var slot = Math.floor(t * 8);
                if (slot & 1) s += rnd(id, slot, 5, 41) < 0.5 ? 1 : -1;
            }
        }
        s = clamp(s, lo, hi);
        return (s - lo) | 0;
    }

    // Composite helper (animations off / previews): frames idx[i] (default: shear 0) over buf.
    function drawTrees(buf, W, H, sprites, idx) {
        if (!buf || !sprites) return;
        for (var i = 0; i < sprites.length; i++) {
            var s = sprites[i], fi = idx && typeof idx[i] === 'number' ? idx[i] : s.zero;
            var F = s.frames[clamp(fi | 0, 0, s.frames.length - 1)];
            for (var y = 0; y < s.h; y++) {
                var Y = s.y + y;
                if (Y < 0 || Y >= H) continue;
                for (var x = 0; x < s.w; x++) {
                    var X = s.x + x, o = (y * s.w + x) * 4;
                    if (X < 0 || X >= W || F[o + 3] === 0) continue;
                    var d = (Y * W + X) * 4;
                    buf[d] = F[o]; buf[d + 1] = F[o + 1]; buf[d + 2] = F[o + 2]; buf[d + 3] = 255;
                }
            }
        }
    }

    return { paint: paint, paintGround: paintGround, treeSprites: treeSprites, swayFrame: swayFrame,
             drawTrees: drawTrees, layout: computeLayout, clearCaches: clearCaches,
             setFullFrames: function (v) { FULL_FRAMES = !!v; clearCaches(); } };
})(Math, Uint8Array, Uint8ClampedArray, Int32Array);

// paintVegetation(buf, W, H, env): draws trees, flowers, shadows and fallen leaves into the RGBA
// scene buffer (v2 API; "animations off" and previews). env = {season:{spring,summer,autumn,
// winter}, light:[r,g,b], snow:0..1, wind:0..1, seed:int, lateral?: ±1 (wind side, default +1)}.
// The crowns lean by 2*wind px at the top toward sign(lateral) (2*wind to the right); in a strong
// wind (> 0.55) the flower heads lean 1 px the same way.
function paintVegetation(buf, W, H, env) { VegImpl.paint(buf, W, H, env); }

// paintGround(buf, W, H, env): only the ground items (flowers, tree shadows, fallen leaves),
// for the per-minute background under the animated tree layer. Same env as paintVegetation.
function paintGround(buf, W, H, env) { VegImpl.paintGround(buf, W, H, env); }

// treeSprites(W, H, env) -> [{x, y, w, h, frames:[RGBA Uint8ClampedArray w*h*4], shears:[int],
//   zero, kind 'oak'|'pine', tid, index, stiff, foot:{x,y}, crown:{x,y,w,h}, key}] in draw
// order (back to front). x, y = screen position of the top-left pixel of every frame;
// frames[i] has the crown sheared by shears[i] px at its top (oak -3..+3, pine -2..+2),
// frames[zero] is the static tree. Alpha is 0 outside the tree, 255 on it; light, season and
// snow are applied. `key` changes whenever the pixels change. Cached: treat as read-only.
function treeSprites(W, H, env) { return VegImpl.treeSprites(W, H, env); }

// swayFrame(tree, tSec, wind 0..1, lateral ±1, gust 0..1, temp degC, index) -> frame index
// into tree.frames. Only sign(lateral) is used (the side the wind blows toward on screen;
// 0 = no side, symmetric sway). Mean lean sign(lateral)*wind*2 px, oscillation (0.5 + 2*wind) px
// modulated by gusts (the gust front reaches the downwind trees later), per-tree phase from
// index, fast 1-px shiver bursts below 0 degC; wind 0 -> tree.zero.
function swayFrame(tree, tSec, wind, lateral, gust, temp, index) {
    return VegImpl.swayFrame(tree, tSec, wind, lateral, gust, temp, index);
}

// layout(seed, W, H) -> {horizonY, trees:[{tid, g, x, y}], flowers:[...]}
function layout(seed, W, H) { return VegImpl.layout(seed, W, H); }

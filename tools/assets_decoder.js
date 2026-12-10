// ---- decoder (appended by tools/build_assets.py into package/contents/code/assets.js) ----
// Layers are stored as base64( raw-deflate( horizontally delta-filtered bytes ) ) so that the
// wallpaper never reads pixels back from a Canvas (which is resampled at fractional DPR).

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64decode(str) {
    var lut = new Int16Array(128), i;
    for (i = 0; i < 128; i++) lut[i] = -1;
    for (i = 0; i < 64; i++) lut[B64.charCodeAt(i)] = i;
    var n = str.length;
    while (n > 0 && str.charAt(n - 1) === '=') n--;
    var out = new Uint8Array((n * 3) >> 2), o = 0, acc = 0, bits = 0;
    for (i = 0; i < n; i++) {
        var v = lut[str.charCodeAt(i) & 127];
        if (v < 0) continue;
        acc = ((acc << 6) | v) & 0xffffff; bits += 6;
        if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255; }
    }
    return o === out.length ? out : out.subarray(0, o);
}

// Minimal raw DEFLATE (RFC 1951) decoder after zlib's puff.c.
var LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
var LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
var DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
var DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
var CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function huff(lengths, n) {
    var count = new Uint16Array(16), offs = new Uint16Array(16), sym = new Uint16Array(n), i;
    for (i = 0; i < n; i++) count[lengths[i]]++;
    count[0] = 0;
    for (i = 1; i < 15; i++) offs[i + 1] = offs[i] + count[i];
    for (i = 0; i < n; i++) if (lengths[i]) sym[offs[lengths[i]]++] = i;
    // 9-bit fast lookup table (codes are stored bit-reversed in the stream)
    var fast = new Uint16Array(512), next = new Uint16Array(16), code = 0, len;
    for (len = 1; len < 16; len++) { code = (code + count[len - 1]) << 1; next[len] = code; }
    for (i = 0; i < n; i++) {
        len = lengths[i];
        if (!len) continue;
        var c = next[len]++;
        if (len > 9) continue;
        var rev = 0;
        for (var b = 0; b < len; b++) rev |= ((c >> b) & 1) << (len - 1 - b);
        for (var f = rev; f < 512; f += 1 << len) fast[f] = (i << 4) | len;
    }
    return { count: count, sym: sym, fast: fast };
}

function inflateRaw(src, outLen) {
    var out = new Uint8Array(outLen), op = 0, ip = 0, bitbuf = 0, bitcnt = 0;
    function bits(need) {
        while (bitcnt < need) {
            if (ip >= src.length) throw new Error('inflate: input exhausted');
            bitbuf |= src[ip++] << bitcnt; bitcnt += 8;
        }
        var v = bitbuf & ((1 << need) - 1);
        bitbuf >>>= need; bitcnt -= need;
        return v;
    }
    function decode(h) {
        while (bitcnt < 9 && ip < src.length) { bitbuf |= src[ip++] << bitcnt; bitcnt += 8; }
        var e = h.fast[bitbuf & 511];
        if (e && (e & 15) <= bitcnt) { var l = e & 15; bitbuf >>>= l; bitcnt -= l; return e >> 4; }
        return decodeSlow(h);
    }
    function decodeSlow(h) {
        var code = 0, first = 0, index = 0;
        for (var len = 1; len < 16; len++) {
            code |= bits(1);
            var count = h.count[len];
            if (code - count < first) return h.sym[index + (code - first)];
            index += count; first += count; first <<= 1; code <<= 1;
        }
        throw new Error('inflate: bad code');
    }
    var fixedL = null, fixedD = null, last, i;
    do {
        last = bits(1);
        var type = bits(2);
        if (type === 0) {
            bitbuf = 0; bitcnt = 0;
            var len0 = src[ip] | (src[ip + 1] << 8); ip += 4;
            for (i = 0; i < len0; i++) out[op++] = src[ip++];
            continue;
        }
        var lencode, distcode;
        if (type === 1) {
            if (!fixedL) {
                var l = new Uint8Array(288);
                for (i = 0; i < 144; i++) l[i] = 8;
                for (; i < 256; i++) l[i] = 9;
                for (; i < 280; i++) l[i] = 7;
                for (; i < 288; i++) l[i] = 8;
                fixedL = huff(l, 288);
                var d = new Uint8Array(30);
                for (i = 0; i < 30; i++) d[i] = 5;
                fixedD = huff(d, 30);
            }
            lencode = fixedL; distcode = fixedD;
        } else if (type === 2) {
            var nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
            var lengths = new Uint8Array(19);
            for (i = 0; i < ncode; i++) lengths[CLORDER[i]] = bits(3);
            var lc = huff(lengths, 19);
            var idx = 0, all = new Uint8Array(nlen + ndist);
            while (idx < nlen + ndist) {
                var sym = decode(lc);
                if (sym < 16) { all[idx++] = sym; continue; }
                var rep, val = 0;
                if (sym === 16) { val = all[idx - 1]; rep = 3 + bits(2); }
                else if (sym === 17) rep = 3 + bits(3);
                else rep = 11 + bits(7);
                while (rep--) all[idx++] = val;
            }
            lencode = huff(all.subarray(0, nlen), nlen);
            distcode = huff(all.subarray(nlen), ndist);
        } else throw new Error('inflate: bad block type');
        for (;;) {
            var s = decode(lencode);
            if (s < 256) { out[op++] = s; continue; }
            if (s === 256) break;
            s -= 257;
            var length = LBASE[s] + bits(LEXT[s]);
            var ds = decode(distcode);
            var dist = DBASE[ds] + bits(DEXT[ds]);
            var from = op - dist;
            for (i = 0; i < length; i++) out[op++] = out[from + i];
        }
    } while (!last);
    if (op !== outLen) throw new Error('inflate: size mismatch ' + op + ' != ' + outLen);
    return out;
}

// returns {w, h, c, data: Uint8Array with c interleaved channels}
function unpack(e) {
    var raw = inflateRaw(b64decode(e.b64), e.w * e.h * e.c);
    var c = e.c, w = e.w, y, x;
    for (y = 0; y < e.h; y++) {                         // undo the horizontal delta filter
        var row = y * w * c, end = row + w * c;
        for (var p = row + c; p < end; p++) raw[p] = (raw[p] + raw[p - c]) & 255;
    }
    return { w: w, h: e.h, c: c, data: raw };
}

function decodeAll() {
    var res = {};
    for (var k in PACK) res[k] = unpack(PACK[k]);
    return res;
}

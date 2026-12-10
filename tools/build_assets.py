"""
BitDay asset builder (design-time only; never used at runtime).

Run with Blender (used here as the image-processing host):
    blender -b --factory-startup --python tools/build_assets.py

It reads the 12 original 4096x2304 paintings from tools/art (left untouched)
and decomposes each one into layers at the native pixel-art resolution (480x270):

Outputs: package/contents/code/assets.js (runtime layers, embedded) and package/contents/code/data.js;
PNG previews of the same layers go to tools/layers/ (design time only):
  * plates.png    : 12 clean backgrounds (sky gradient, sea, grass) stacked vertically,
                    with sun/moon disc, its glow, clouds and stars removed.
  * glow_sky.png  : additive glow around the light source (sky part), 320x320 per keyframe,
                    centred on the light, value = glow + 32.
  * glow_gnd.png  : additive glow on sea/grass under a low sun, 320x58 per keyframe,
                    horizontally centred on the light, value = glow + 32.
  * clouds.png    : cloud sprite atlas; R = shade level (1 highlight, 2 body, 3 shadow) * 80,
                    A = 255 inside the cloud.
  * terrain.png   : 480x58 class map of the band below the horizon
                    (R: 0 sea, 1 dark outline, 2 grass, 3 ground).
  * ../code/data.js : keyframe metadata (light positions, disc colours, cloud palettes,
                    sprite rectangles, star colours).

The originals are 480x270 pixel art upscaled to 1600x900 then 4096x2304 (nearest),
with smooth glow / gradient overlays painted at high resolution.
"""
import os, sys, json, zlib, struct
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SRC = os.path.join(HERE, "art")
OUT = os.path.join(HERE, "layers")          # design-time PNG previews of the layers (runtime uses assets.js)
CODE = os.path.join(ROOT, "package", "contents", "code")
CACHE = os.environ.get("BITDAY_CACHE")  # optional dir with <name>.npy 4096x2304x3 uint8 arrays

NAMES = ["01-Early-Morning", "02-Mid-Morning", "03-Late-Morning", "04-Early-Afternoon",
         "05-Mid-Afternoon", "06-Late-Afternoon", "07-Early-Evening", "08-Mid-Evening",
         "09-Late-Evening", "10-Early-Night", "11-Mid-Night", "12-Late-Night"]
H, W, HZ = 270, 480, 212          # native size, first sea row
GLOW_R = 160                      # glow window half-size
GLOW_OFF = 32                     # glow encoding offset
# light centre (x, y) and disc radius at native resolution; measured on the paintings
LIGHT = {'01-Early-Morning': (84.5, 224, 15), '02-Mid-Morning': (84.5, 215, 15), '03-Late-Morning': (117.5, 121.5, 15),
         '04-Early-Afternoon': (178.5, 62.5, 15), '05-Mid-Afternoon': (239.5, 33.5, 15), '06-Late-Afternoon': (301.5, 62.5, 15),
         '07-Early-Evening': (359.5, 117.5, 15), '08-Mid-Evening': (397.5, 216, 15), '09-Late-Evening': (398, 223, 15),
         '10-Early-Night': (88, 105.5, 12), '11-Mid-Night': (240, 38.5, 12), '12-Late-Night': (378, 105.5, 12)}
# hand-placed boxes around clouds (x0, y0, x1, y1), exclusive
BOX = {'01-Early-Morning': [[5, 145, 105, 186], [372, 145, 480, 190]],
       '02-Mid-Morning': [[85, 138, 162, 198]],
       '03-Late-Morning': [[0, 146, 34, 184], [42, 170, 74, 190], [128, 146, 232, 190]],
       '04-Early-Afternoon': [[78, 145, 148, 190], [206, 172, 224, 184], [222, 143, 305, 183]],
       '05-Mid-Afternoon': [[126, 145, 198, 190], [226, 176, 256, 192], [255, 143, 352, 183]],
       '06-Late-Afternoon': [[0, 138, 58, 190], [215, 143, 285, 189], [345, 140, 445, 182]],
       '07-Early-Evening': [[12, 136, 85, 190], [240, 143, 305, 190], [430, 150, 480, 184]],
       '08-Mid-Evening': [[95, 135, 160, 188], [315, 145, 396, 192]],
       '09-Late-Evening': [[165, 135, 235, 192], [395, 142, 462, 190]],
       '10-Early-Night': [[0, 145, 100, 192], [245, 135, 315, 192]],
       '11-Mid-Night': [[135, 145, 285, 192], [430, 135, 480, 190]],
       '12-Late-Night': [[315, 155, 385, 180]]}

yy, xx = np.mgrid[0:H, 0:W]


# ---------------------------------------------------------------- I/O
def load_original(name):
    if CACHE and os.path.exists(os.path.join(CACHE, name + ".npy")):
        return np.load(os.path.join(CACHE, name + ".npy"))
    import bpy  # Blender is the image loader
    img = bpy.data.images.load(os.path.join(SRC, name + ".png"), check_existing=False)
    img.colorspace_settings.name = 'Non-Color'
    w, h = img.size
    a = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(a)
    bpy.data.images.remove(img)
    return (a.reshape(h, w, 4)[::-1, :, :3] * 255 + 0.5).astype(np.uint8)


def write_png(path, a):
    a = np.ascontiguousarray(np.clip(np.round(a), 0, 255).astype(np.uint8))
    h, w, c = a.shape
    raw = b''.join(b'\x00' + a[y].tobytes() for y in range(h))
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    ct = {3: 2, 4: 6}[c]
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, ct, 0, 0, 0))
                + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def pack_layer(a):
    """horizontal delta filter + raw deflate + base64 (decoded by tools/assets_decoder.js)"""
    import base64
    a = np.ascontiguousarray(np.clip(np.round(a), 0, 255).astype(np.uint8))
    if a.ndim == 2:
        a = a[..., None]
    h, w, c = a.shape
    d = a.astype(np.int16)
    d[:, 1:] = (a[:, 1:].astype(np.int16) - a[:, :-1].astype(np.int16)) & 255
    co = zlib.compressobj(9, zlib.DEFLATED, -15, 9)
    raw = co.compress(d.astype(np.uint8).tobytes()) + co.flush()
    return dict(w=int(w), h=int(h), c=int(c), b64=base64.b64encode(raw).decode('ascii'))


def to_native(a):
    """4096x2304 -> 1600x900 -> 480x270 by sampling cell centres (inverse of nearest upscale)."""
    def idx(n_src, n_dst):
        return np.floor((np.arange(n_src) + 0.5) * n_dst / n_src).astype(int)
    m = a[idx(900, a.shape[0])][:, idx(1600, a.shape[1])]
    return m[idx(270, 900)][:, idx(480, 1600)]


# ---------------------------------------------------------------- helpers
def conv1(z, k, axis):
    p = (len(k) - 1) // 2
    return np.apply_along_axis(lambda v: np.convolve(np.pad(v, p, mode='edge'), k, mode='valid'), axis, z)


def kern(sig):
    k = np.exp(-0.5 * (np.arange(-int(5 * sig), int(5 * sig) + 1) / sig) ** 2)
    return k / k.sum()


def nblur(img, valid, sig, sigx=None):
    """normalised (masked) gaussian blur; holes far from valid data use a wider kernel"""
    ky = kern(sig); kx = kern(sigx if sigx else sig)
    w = conv1(conv1(valid.astype(float), ky, 0), kx, 1)
    out = np.stack([conv1(conv1(img[..., c] * valid, ky, 0), kx, 1) for c in range(img.shape[2])], axis=2)
    res = out / np.maximum(w, 1e-9)[..., None]
    hole = w < 0.05
    if hole.any() and sig < 20:
        big, _ = nblur(img, valid, sig * 4, (sigx or sig) * 4)
        res[hole] = big[hole]
    return res, w


def inpaint_rows(img, mask):
    """replace masked pixels by texture copied from the same row (even offset keeps dither phase)"""
    out = img.copy()
    for y in np.unique(np.nonzero(mask)[0]):
        xs = np.nonzero(mask[y])[0]
        for run in np.split(xs, np.nonzero(np.diff(xs) > 1)[0] + 1):
            x0, x1 = run[0], run[-1] + 1
            w = x1 - x0; dx = w + (w % 2)
            for x in range(x0, x1):
                for k in range(0, 80):
                    sx = None
                    for sgn in (-1, 1):
                        c = x + sgn * (dx + 2 * k)
                        if 0 <= c < W and not mask[y, c]:
                            sx = c; break
                    if sx is not None:
                        out[y, x] = img[y, sx]; break
    return out


def components(m):
    lab = np.zeros(m.shape, int); cur = 0; out = []
    for y, x in zip(*np.nonzero(m)):
        if lab[y, x]:
            continue
        cur += 1; st = [(y, x)]; lab[y, x] = cur; pts = []
        while st:
            cy, cx = st.pop(); pts.append((cy, cx))
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < m.shape[0] and 0 <= nx < m.shape[1] and m[ny, nx] and not lab[ny, nx]:
                        lab[ny, nx] = cur; st.append((ny, nx))
        out.append(np.array(pts))
    return out


def clean_mask(m):
    keep = np.zeros_like(m)
    for p in components(m):
        if len(p) >= 8 and (p[:, 0].max() - p[:, 0].min()) >= 2:
            keep[p[:, 0], p[:, 1]] = True
    inner = (~keep[1:-1, 1:-1]) & keep[:-2, 1:-1] & keep[2:, 1:-1] & keep[1:-1, :-2] & keep[1:-1, 2:]
    keep[1:-1, 1:-1] |= inner
    return keep


def kmeans1d(v, k=3, it=30):
    c = np.percentile(v, np.linspace(15, 85, k))
    for _ in range(it):
        lab = np.argmin(np.abs(v[:, None] - c[None, :]), axis=1)
        for j in range(k):
            if (lab == j).any():
                c[j] = v[lab == j].mean()
    return np.sort(c)


# ---------------------------------------------------------------- per keyframe decomposition
def decompose(name, a):
    a = a.astype(float)
    cx, cy, rd = LIGHT[name]
    r = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
    sky = yy < HZ; gnd = ~sky
    box = np.zeros((H, W), bool)
    for x0, y0, x1, y1 in BOX[name]:
        box[y0:y1, x0:x1] = True
    disc = (r < rd + 14) & sky
    disc_sea = (r < rd + 4) & (yy >= HZ) & (yy < HZ + 3)
    lum = a.mean(axis=2)
    from numpy.lib.stride_tricks import sliding_window_view
    med = np.median(sliding_window_view(np.pad(lum, 2, mode='edge'), (5, 5)).reshape(H, W, 25), axis=2)
    star = (lum - med > 12) & (yy < HZ - 2) & ~box & ~(r < rd + 12)
    if np.mean(lum[:150]) > 90:
        star[:] = False
    st = star.copy()
    st[1:] |= star[:-1]; st[:-1] |= star[1:]; st[:, 1:] |= star[:, :-1]; st[:, :-1] |= star[:, 1:]
    excl = box | disc | st
    far = np.abs(xx - cx) > 170
    R = np.zeros((H, 3))
    for y in range(H):
        s = far[y] & ~excl[y]
        if s.sum() < 10:
            s = ~excl[y]
        R[y] = np.median(a[y, s], axis=0)
    D = a - R[:, None, :]
    Gs, _ = nblur(D, (~excl) & sky, 3.0); Gs[gnd] = 0
    Gg, _ = nblur(D, (~excl) & gnd, 1.5, 9.0); Gg[sky] = 0
    G = Gs + Gg
    rad = np.zeros(300)
    for k in range(300):
        s = (r >= k) & (r < k + 1) & ~excl
        rad[k] = np.abs(G[s]).mean() if s.sum() else 0
    Rg = next((k for k in range(int(rd) + 16, 300) if rad[k] < 0.6), 299)
    Rg = min(max(Rg, rd + 18), GLOW_R - 8)
    taper = np.clip((Rg + 8 - r) / 8, 0, 1)
    if cy <= 150:
        taper = np.where(gnd, 0, taper)
    G = G * taper[..., None]
    plate = inpaint_rows(a - G, (excl & sky) | disc_sea)
    G[disc_sea] = (a - plate)[disc_sea]
    ann = (r >= rd + 1) & (r < rd + 14) & sky & ~box
    G[ann] = (a - plate)[ann]
    ring = (r >= rd + 1) & (r < rd + 2.5) & sky
    if ring.sum() > 3:
        G[(r < rd + 1) & sky] = np.median(G[ring], axis=0)
    sprites = []
    for (x0, y0, x1, y1) in BOX[name]:
        diff = np.abs((a - G)[y0:y1, x0:x1] - plate[y0:y1, x0:x1]).max(axis=2)
        amp = []
        for y in range(y0, y1):
            s = far[y] & ~excl[y]
            amp.append(np.percentile(np.abs(a[y, s] - R[y]).max(axis=1), 95) if s.sum() > 5 else 10)
        m = clean_mask(diff > (2 * np.array(amp)[:, None] + 6))
        # drop anti-aliased edge pixels that are almost the sky colour
        near_bg = np.abs((a - G)[y0:y1, x0:x1] - plate[y0:y1, x0:x1]).max(axis=2) < 22
        m &= ~near_bg
        if m.sum() == 0:
            continue
        ys, xs = np.nonzero(m)
        sy0, sy1, sx0, sx1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
        sprites.append(dict(x=x0 + sx0, y=y0 + sy0, mask=m[sy0:sy1, sx0:sx1],
                            rgb=(a - G)[y0 + sy0:y0 + sy1, x0 + sx0:x0 + sx1]))
    disc_px = a[(r < rd - 2) & sky]
    disc_rgb = disc_px.mean(axis=0) if len(disc_px) else None
    starcol = a[star].mean(axis=0) if star.any() else None
    prof = np.zeros((GLOW_R + 1, 3))
    for k in range(GLOW_R + 1):
        sel = (r >= k) & (r < k + 1) & sky & ~box
        prof[k] = np.median(G[sel], axis=0) if sel.sum() > 3 else (prof[k - 1] if k else 0)
    return dict(plate=plate, G=G, sprites=sprites, disc=disc_rgb, star=starcol, Rg=int(Rg), prof=prof)


def main():
    os.makedirs(OUT, exist_ok=True)
    frames = {}
    for n in NAMES:
        print("decomposing", n, flush=True)
        frames[n] = decompose(n, to_native(load_original(n)))
    # ---- plates
    layers = {}
    layers['plates'] = np.concatenate([frames[n]['plate'] for n in NAMES], axis=0)
    write_png(os.path.join(OUT, "plates.png"), layers['plates'])
    # ---- glow windows
    gsky = np.zeros((2 * GLOW_R * len(NAMES), 2 * GLOW_R, 3)) + GLOW_OFF
    ggnd = np.zeros(((H - HZ) * len(NAMES), 2 * GLOW_R, 3)) + GLOW_OFF
    for i, n in enumerate(NAMES):
        cx, cy, _ = LIGHT[n]
        ox, oy = int(np.floor(cx)) - GLOW_R, int(np.floor(cy)) - GLOW_R
        G = frames[n]['G']
        prof = frames[n]['prof']
        wyy, wxx = np.mgrid[0:2 * GLOW_R, 0:2 * GLOW_R]
        gx, gy = wxx + ox, wyy + oy
        rr = np.sqrt((gx - cx) ** 2 + (gy - cy) ** 2)
        radial = prof[np.minimum(rr, GLOW_R).astype(int)]
        valid = (gx >= 0) & (gx < W) & (gy >= 0) & (gy < HZ)
        win = radial.copy()
        win[valid] = G[gy[valid], gx[valid]]
        taper = np.clip((GLOW_R - 2 - rr) / 12, 0, 1)[..., None]
        gsky[i * 2 * GLOW_R:(i + 1) * 2 * GLOW_R] = win * taper + GLOW_OFF
        band = np.zeros((H - HZ, 2 * GLOW_R, 3))
        cols = np.arange(2 * GLOW_R) + ox
        for j, x in enumerate(cols):
            src = x if 0 <= x < W else int(round(2 * cx - x))
            if 0 <= src < W:
                band[:, j] = G[HZ:, src]
        dxx = np.abs(cols - cx)
        band *= np.clip((GLOW_R - 2 - dxx) / 12, 0, 1)[None, :, None]
        ggnd[i * (H - HZ):(i + 1) * (H - HZ)] = band + GLOW_OFF
    write_png(os.path.join(OUT, "glow_sky.png"), gsky)
    write_png(os.path.join(OUT, "glow_gnd.png"), ggnd)
    layers['glowSky'] = gsky
    layers['glowGnd'] = ggnd
    # ---- clouds: shade levels per sprite, palettes per keyframe
    palettes = {}
    sprites = []
    for n in NAMES:
        sp = frames[n]['sprites']
        if not sp:
            continue
        lumall = np.concatenate([s['rgb'][s['mask']].mean(axis=1) for s in sp])
        centers = kmeans1d(lumall, 3)
        cols = np.concatenate([s['rgb'][s['mask']] for s in sp])
        labs = np.argmin(np.abs(lumall[:, None] - centers[None, :]), axis=1)
        pal = []
        for j in (2, 1, 0):  # highlight, body, shadow
            pal.append([int(np.clip(round(v), 0, 255)) for v in np.median(cols[labs == j], axis=0)])
        palettes[n] = pal
        for s in sp:
            l = s['rgb'].mean(axis=2)
            lv = 3 - np.argmin(np.abs(l[..., None] - centers[None, None, :]), axis=2)  # 1 highlight .. 3 shadow
            lv[~s['mask']] = 0
            sprites.append(dict(frame=n, x=int(s['x']), y=int(s['y']), lv=lv))
    if '12-Late-Night' not in palettes:  # no clouds painted at 12: darker version of 11
        palettes['12-Late-Night'] = [[int(c * 0.9) for c in col] for col in palettes['11-Mid-Night']]
    ax = ay = rowh = 0; rects = []
    for s in sprites:
        h, w = s['lv'].shape
        if ax + w > 480:
            ax = 0; ay += rowh + 1; rowh = 0
        rects.append((ax, ay, w, h)); ax += w + 1; rowh = max(rowh, h)
    atlas = np.zeros((ay + rowh + 1, 480, 4))
    for s, (x, y, w, h) in zip(sprites, rects):
        lv = s['lv']
        atlas[y:y + h, x:x + w, 0] = lv * 80
        atlas[y:y + h, x:x + w, 3] = np.where(lv > 0, 255, 0)
    write_png(os.path.join(OUT, "clouds.png"), atlas)
    layers['clouds'] = atlas[..., [0, 3]]
    # ---- terrain classes from the clean noon plate
    p = frames['05-Mid-Afternoon']['plate'][HZ:]
    lum = p.mean(axis=2)
    cls = np.zeros(p.shape[:2])
    green = (p[..., 1] > p[..., 2] + 15)
    cls[green] = 2
    cls[(lum < 110) & ~green] = 1
    cls[np.arange(H - HZ)[:, None].repeat(W, 1) >= 31] = 3  # smooth ground gradient below the grass texture
    t = np.zeros((H - HZ, W, 3)); t[..., 0] = cls
    write_png(os.path.join(OUT, "terrain.png"), t)
    layers['terrain'] = cls
    # ---- metadata
    kf = []
    for n in NAMES:
        cx, cy, rd = LIGHT[n]
        f = frames[n]
        disc = f['disc']
        kf.append(dict(name=n, light=dict(x=cx, y=cy, r=rd, type='moon' if rd == 12 else 'sun'),
                       glowOrigin=[int(np.floor(cx)) - GLOW_R, int(np.floor(cy)) - GLOW_R],
                       disc=[int(round(v)) for v in disc] if disc is not None and not np.isnan(disc).any() else None,
                       star=[int(round(v)) for v in f['star']] if f['star'] is not None else None,
                       clouds=palettes[n], glowRadius=f['Rg']))
    data = dict(native=[W, H], horizonRow=HZ, glowR=GLOW_R, glowOffset=GLOW_OFF, keyframes=kf,
                sprites=[dict(frame=s['frame'], x=s['x'], y=s['y'], ax=r[0], ay=r[1], w=r[2], h=r[3])
                         for s, r in zip(sprites, rects)])
    os.makedirs(CODE, exist_ok=True)
    with open(os.path.join(CODE, "data.js"), "w") as f:
        f.write(".pragma library\n// Generated by tools/build_assets.py - do not edit by hand.\n")
        f.write("var DATA = " + json.dumps(data, separators=(',', ':')) + ";\n")
    pack = {k: pack_layer(v) for k, v in layers.items()}
    with open(os.path.join(HERE, "assets_decoder.js")) as f:
        decoder = f.read()
    with open(os.path.join(CODE, "assets.js"), "w") as f:
        f.write(".pragma library\n// Generated by tools/build_assets.py - do not edit by hand.\n")
        f.write("// Layer images, embedded so no pixel is ever read back from a Canvas.\n")
        f.write("var PACK = " + json.dumps(pack, separators=(',', ':')) + ";\n")
        f.write(decoder)
    print("done:", len(sprites), "cloud sprites;", "assets.js", os.path.getsize(os.path.join(CODE, "assets.js")), "bytes")


if __name__ == "__main__" or "bpy" in sys.modules:
    main()

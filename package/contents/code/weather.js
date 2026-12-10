.pragma library
// BitDay — weather vector (one continuous sky level, precipitation type fractions, wind with
// direction), safety constraints, manual weather and the settings steps, Open-Meteo client
// (snapped to the steps), IP geolocation, NOAA Kp index and the weather holder (immediate changes).
// Pure ES2017, no module-level mutable state (shared between wallpaper instances).

// sky is CONTINUOUS in [0, 4] (0 = level 1 "Ciel clair" … 4 = level 5 "Couvert"); windDir is degrees FROM
// (0..360); temp is °C; every other key is 0..1. There is no darkness key: renderers derive it from
// sky / precip / storm.
var KEYS = ['sky', 'precip', 'snowFrac', 'hailFrac', 'fog', 'storm', 'wind', 'windDir', 'gust', 'snowGround', 'temp'];
var SKY_MAX = 4;
var LEVEL_NAMES = ['Ciel clair', 'Peu nuageux', 'Nuageux', 'Très nuageux', 'Couvert'];
var WIND_FULL_KMH = 70;                  // wind = clamp(kmh / 70, 0, 1)
var DEFAULT_TEMP = 10;

function CLEAR() {
    return {
        sky: 0, precip: 0, snowFrac: 0, hailFrac: 0, fog: 0, storm: 0,
        wind: 0.15, windDir: 270, gust: 0.2, snowGround: 0, temp: DEFAULT_TEMP
    };
}

function clamp01(x) {
    return x < 0 ? 0 : (x > 1 ? 1 : x);
}

function clamp(x, a, b) {
    return x < a ? a : (x > b ? b : x);
}

function num(x) {
    if (x === null || x === undefined || x === '') return NaN;
    var n = Number(x);
    return isFinite(n) ? n : NaN;
}

// Degrees → [0, 360).
function wrapDeg(d) {
    var r = d % 360;
    if (r < 0) r += 360;
    if (r >= 360 || r === 0) r = 0;      // also turns -0 into +0
    return r;
}

// Any object → a complete weather vector (missing/invalid components take the CLEAR value;
// sky clamped to 0..4, other 0..1 keys clamped, windDir wrapped, temp limited to a sane range).
function normalize(v) {
    var c = CLEAR();
    if (!v || typeof v !== 'object') return c;
    for (var i = 0; i < KEYS.length; i++) {
        var k = KEYS[i];
        var n = num(v[k]);
        if (isNaN(n)) continue;
        if (k === 'windDir') c[k] = wrapDeg(n);
        else if (k === 'temp') c[k] = clamp(n, -90, 60);
        else if (k === 'sky') c[k] = clamp(n, 0, SKY_MAX);
        else c[k] = clamp01(n);
    }
    return c;
}

function copy(v) {
    var o = {};
    for (var i = 0; i < KEYS.length; i++) o[KEYS[i]] = v[KEYS[i]];
    return o;
}

// ---------------------------------------------------------------------------------------------
// Safety rules. Applied to every vector the module hands out.

// Maximum precipitation (rain, snow and hail alike) for a sky value: none at levels 1–2, light
// (≤ 0.3) at level 3, moderate (≤ 0.6) at level 4, up to 1 at level 5; linear in between.
function precipCap(sky) {
    var s = num(sky);
    if (isNaN(s) || s <= 1) return 0;
    if (s <= 2) return 0.3 * (s - 1);
    if (s <= 3) return 0.3 + 0.3 * (s - 2);
    if (s <= 4) return 0.6 + 0.4 * (s - 3);
    return 1;
}

// Hail only from level 4 (0 at level 3, full at level 4); the excess falls as rain. No storm needed.
function hailCap(sky) {
    var s = num(sky);
    return isNaN(s) ? 0 : clamp01(s - 2);
}

// Thunder only with a very cloudy or overcast sky: 0 below level 4 (sky < 3), 0.5 at level 4, full from
// level 4.5. Stepped at sky 3; a ramp still never
// pops a storm because the controller ramps the storm itself and holds the sky at level 4 until it has faded.
function stormCap(sky) {
    var s = num(sky);
    return (isNaN(s) || s < 3) ? 0 : clamp01(0.5 + (s - 3));
}

function constrain(v) {
    var o = normalize(v);
    // type fractions: hail needs a very cloudy sky (the excess becomes rain), then snow + hail ≤ 1
    var s = o.snowFrac, h = o.hailFrac;
    var hc = hailCap(o.sky);
    if (h > hc) h = hc;
    if (s + h > 1 + 1e-12) {
        s = s / (s + h);
        h = 1 - s;
        if (h < 0) h = 0;
    }
    o.snowFrac = s;
    o.hailFrac = h;
    // precipitation is capped by the sky level that can produce it
    var pc = precipCap(o.sky);
    if (o.precip > pc) o.precip = pc;
    // thunder needs a very cloudy or overcast sky; it does not need rain (dry thunderstorm)
    var sc = stormCap(o.sky);
    if (o.storm > sc) o.storm = sc;
    return o;
}

// ---------------------------------------------------------------------------------------------
// Wind on screen: left or right only, no perspective. dir = meteorological direction
// the wind comes FROM (0 = N, 90 = E). 16-point sector idx = round(dir / 22.5) mod 16:
// 0..7 (from N … SSE) → everything moves toward the WEST, 8..15 (from S … NNW) → toward the EAST.
// The viewer faces the equator: northern hemisphere (facingSouth) west = screen RIGHT; southern mirrored.
// lateral + = moves right. away is always 0 (kept in the shape for the consumers).

function windSector(dir) {
    var d = num(dir);
    if (isNaN(d)) return -1;
    return Math.round(wrapDeg(d) / 22.5) % 16;
}

function windScreen(dir, facingSouth) {
    var idx = windSector(dir);
    if (idx < 0) return { lateral: 0, away: 0 };
    var towardWest = idx <= 7;
    var south = (facingSouth === undefined || facingSouth === null) ? true : !!facingSouth;
    var lateral = (towardWest === south) ? 1 : -1;
    return { lateral: lateral, away: 0 };
}

// ---------------------------------------------------------------------------------------------
// Sky levels (the 5-step "Ciel" slider)

function skyFromLevel(level) {
    var l = num(level);
    if (isNaN(l)) return 0;
    return clamp(l, 1, 5) - 1;
}

function levelName(level) {
    var l = num(level);
    if (isNaN(l)) l = 1;
    return LEVEL_NAMES[Math.round(clamp(l, 1, 5)) - 1];
}

// ---------------------------------------------------------------------------------------------
// Manual weather (settings sliders)

// m = {sky: level 1..5 (slider), precip 0..1, precipType 'rain'|'snow'|'hail', windKmh, windDir (FROM),
// fog 0..1, storm 0..1} (+ optional temp, snowGround).
function fromManual(m) {
    if (!m || typeof m !== 'object') m = {};
    var o = CLEAR();
    var level = num(m.sky);
    o.sky = isNaN(level) ? 0 : skyFromLevel(level);
    var p = num(m.precip);
    o.precip = isNaN(p) ? 0 : clamp01(p);
    var storm = num(m.storm);
    o.storm = isNaN(storm) ? 0 : clamp01(storm);
    var fog = num(m.fog);
    o.fog = isNaN(fog) ? 0 : clamp01(fog);
    var type = m.precipType === 'snow' || m.precipType === 'hail' ? m.precipType : 'rain';
    o.snowFrac = type === 'snow' ? 1 : 0;
    o.hailFrac = type === 'hail' ? 1 : 0;
    var kmh = num(m.windKmh);
    o.wind = isNaN(kmh) ? CLEAR().wind : clamp01(kmh / WIND_FULL_KMH);
    var dir = num(m.windDir);
    o.windDir = isNaN(dir) ? CLEAR().windDir : wrapDeg(dir);
    o.gust = clamp01(0.25 + 0.5 * o.wind);
    // snow on the ground and temperature follow the precipitation that can actually fall
    var eff = constrain(o);
    var sg = num(m.snowGround);
    o.snowGround = !isNaN(sg) ? clamp01(sg) : eff.snowFrac * clamp01(eff.precip * 1.3);
    var t = num(m.temp);
    if (!isNaN(t)) o.temp = t;
    else if (eff.precip > 0) o.temp = type === 'snow' ? -2 : 8;
    else o.temp = DEFAULT_TEMP;
    return constrain(o);
}

// ---------------------------------------------------------------------------------------------
// Settings page steps. The sky level decides: precipitation and storm steps are capped by it.
var PRECIP_STEPS = [0, 0.3, 0.6, 0.85, 1];
var PRECIP_NAMES = ['Aucune', 'Faible', 'Moyenne', 'Forte', 'Drache'];
var MAX_PRECIP_STEP = [0, 0, 1, 2, 4];          // by sky level 1..5 (precipCap: 0, 0, 0.3, 0.6, 1)
var WIND_STEPS_KMH = [0, 12, 30, 55];
var WIND_NAMES = ['Aucun', 'Faible', 'Moyen', 'Fort'];
var FOG_STEPS = [0, 0.25, 0.5, 0.75, 1];
var FOG_NAMES = ['Aucun', 'Faible', 'Moyen', 'Épais', 'Purée de pois'];
var STORM_STEPS = [0, 0.5, 1];
var STORM_NAMES = ['Aucun', 'Loin', 'Proche'];
var MAX_STORM_STEP = [0, 0, 0, 1, 2];           // stormCap: 0 below level 4, 0.5 at 4, 1 at 5

function stepIn(list, i) { var n = Math.round(num(i)); if (isNaN(n)) n = 0; return list[clamp(n, 0, list.length - 1)]; }
function levelIdx(level) { var l = Math.round(num(level)); return isNaN(l) ? 0 : clamp(l, 1, 5) - 1; }
function maxPrecipStep(level) { return MAX_PRECIP_STEP[levelIdx(level)]; }
function maxStormStep(level) { return MAX_STORM_STEP[levelIdx(level)]; }

// c = {sky: 1..5, precip: 0..4, precipType, wind: 0..3, windFrom: 'east'|'west', fog: 0..4, storm: 0..2}
// → a manual spec for fromManual (steps above the sky's caps are lowered to the cap).
function manualFromSteps(c) {
    c = c || {};
    var lvl = levelIdx(c.sky) + 1;
    var pi = Math.min(Math.round(num(c.precip)) || 0, maxPrecipStep(lvl));
    var si = Math.min(Math.round(num(c.storm)) || 0, maxStormStep(lvl));
    return { sky: lvl, precip: stepIn(PRECIP_STEPS, pi), precipType: c.precipType || 'rain',
        windKmh: stepIn(WIND_STEPS_KMH, c.wind), windDir: c.windFrom === 'east' ? 90 : 270,
        fog: stepIn(FOG_STEPS, c.fog), storm: stepIn(STORM_STEPS, si) };
}

// Live weather snapped to the settings steps, so real weather looks exactly like one position of the sliders:
// sky → nearest level, precipitation / fog / storm / wind → nearest step (within the sky's caps), wind direction →
// from the east or from the west (same screen motion as the real direction), precipitation → its dominant type.
function nearestStep(list, x, maxIdx) {
    var best = 0;
    for (var i = 1; i <= Math.min(maxIdx, list.length - 1); i++) if (Math.abs(list[i] - x) < Math.abs(list[best] - x)) best = i;
    return best;
}
function snapToSteps(v) {
    if (!v) return v;
    var o = copy(normalize(v));
    var lvl = Math.round(clamp(o.sky, 0, SKY_MAX)) + 1;
    o.sky = lvl - 1;
    o.precip = PRECIP_STEPS[nearestStep(PRECIP_STEPS, o.precip, maxPrecipStep(lvl))];
    o.storm = STORM_STEPS[nearestStep(STORM_STEPS, o.storm, maxStormStep(lvl))];
    o.fog = FOG_STEPS[nearestStep(FOG_STEPS, o.fog, FOG_STEPS.length - 1)];
    var kmh = WIND_STEPS_KMH[nearestStep(WIND_STEPS_KMH, o.wind * WIND_FULL_KMH, WIND_STEPS_KMH.length - 1)];
    o.wind = clamp01(kmh / WIND_FULL_KMH);
    o.gust = clamp01(0.25 + 0.5 * o.wind);
    o.windDir = windSector(o.windDir) <= 7 ? 90 : 270;
    if (o.precip > 0) {
        var rain = 1 - o.snowFrac - o.hailFrac;
        o.snowFrac = o.snowFrac > rain && o.snowFrac >= o.hailFrac ? 1 : 0;
        o.hailFrac = !o.snowFrac && o.hailFrac > rain ? 1 : 0;
    }
    return constrain(o);
}

// ---------------------------------------------------------------------------------------------
// Open-Meteo forecast

var CURRENT_FIELDS = 'weather_code,cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,'
    + 'precipitation,rain,showers,snowfall,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,'
    + 'snow_depth,is_day,temperature_2m';

function fmtCoord(x) {
    var n = num(x);
    return isNaN(n) ? '0' : String(Math.round(n * 1000) / 1000);
}

function buildForecastUrl(lat, lon) {
    return 'https://api.open-meteo.com/v1/forecast?latitude=' + fmtCoord(lat)
        + '&longitude=' + fmtCoord(lon)
        + '&current=' + CURRENT_FIELDS
        + '&wind_speed_unit=kmh&timezone=auto&forecast_days=1';
}

// WMO weather interpretation codes. cover = total cover (0..1) used only when every cloud field is
// missing; precip = intensity used only when every precipitation field is missing
// (light 0.2 / moderate 0.5 / heavy 0.85); snow → snowFrac ≥ 0.8; hail → hailFrac 0.6;
// minSky = the sky level the code implies at least (stratiform precipitation 3.6, thunderstorm 2.5 + storm,
// so the storm cap allows the coded storm: 95 → 3.1, 96 → 3.3, 99 → 3.5).
var WMO = {
    0:  { cover: 0 },
    1:  { cover: 0.2 },
    2:  { cover: 0.5 },
    3:  { cover: 1 },
    45: { cover: 0.6, fog: 0.7 },
    48: { cover: 0.6, fog: 0.85 },
    51: { cover: 0.9, precip: 0.2,  minSky: 3.6 },                // bruine
    53: { cover: 0.9, precip: 0.5,  minSky: 3.6 },
    55: { cover: 1,   precip: 0.85, minSky: 3.6 },
    56: { cover: 0.9, precip: 0.2,  minSky: 3.6 },                // bruine verglaçante
    57: { cover: 1,   precip: 0.85, minSky: 3.6 },
    61: { cover: 1,   precip: 0.2,  minSky: 3.6 },                // pluie
    63: { cover: 1,   precip: 0.5,  minSky: 3.6 },
    65: { cover: 1,   precip: 0.85, minSky: 3.6 },
    66: { cover: 1,   precip: 0.2,  minSky: 3.6 },                // pluie verglaçante
    67: { cover: 1,   precip: 0.85, minSky: 3.6 },
    71: { cover: 1,   precip: 0.2,  minSky: 3.6, snow: true },    // neige
    73: { cover: 1,   precip: 0.5,  minSky: 3.6, snow: true },
    75: { cover: 1,   precip: 0.85, minSky: 3.6, snow: true },
    77: { cover: 1,   precip: 0.2,  minSky: 3.6, snow: true },    // grains de neige
    80: { cover: 0.7, precip: 0.2 },                              // averses
    81: { cover: 0.85, precip: 0.5 },
    82: { cover: 1,   precip: 0.85 },
    85: { cover: 0.8, precip: 0.2,  snow: true },                 // averses de neige
    86: { cover: 1,   precip: 0.85, snow: true },
    95: { cover: 1,   precip: 0.5,  minSky: 3.1, storm: 0.6 },    // orage
    96: { cover: 1,   precip: 0.5,  minSky: 3.3, storm: 0.8, hail: true },   // orage + grêle
    99: { cover: 1,   precip: 0.85, minSky: 3.5, storm: 1,   hail: true }
};

// Total cloud cover (%) → continuous sky: < 10 → 0, 10–35 → 0..1, 35–65 → 1..2, 65–90 → 2..3,
// 90–100 → 3..4 (linear inside each band, continuous).
function skyFromCloudCover(pct) {
    var p = num(pct);
    if (isNaN(p) || p <= 10) return 0;
    if (p < 35) return (p - 10) / 25;
    if (p < 65) return 1 + (p - 35) / 30;
    if (p < 90) return 2 + (p - 65) / 25;
    return 3 + (Math.min(p, 100) - 90) / 10;
}

function windToKmh(v, unit) {
    if (unit === 'm/s' || unit === 'ms') return v * 3.6;
    if (unit === 'mp/h' || unit === 'mph') return v * 1.609344;
    if (unit === 'kn' || unit === 'kt') return v * 1.852;
    return v;
}

function pick(obj, a, b) {
    return obj[a] !== undefined ? obj[a] : obj[b];
}

function fromOpenMeteo(json) {
    var out = CLEAR();
    if (!json || typeof json !== 'object') return constrain(out);
    var cur = (json.current && typeof json.current === 'object') ? json.current
        : ((json.current_weather && typeof json.current_weather === 'object') ? json.current_weather : {});
    var units = (json.current_units && typeof json.current_units === 'object') ? json.current_units
        : ((json.current_weather_units && typeof json.current_weather_units === 'object') ? json.current_weather_units : {});

    var code = num(pick(cur, 'weather_code', 'weathercode'));
    var ci = isNaN(code) ? -1 : Math.round(code);
    var w = WMO[ci] || {};

    // --- sky: total cloud cover (layers or the code only when it is missing), raised by the code
    var cc = num(pick(cur, 'cloud_cover', 'cloudcover'));
    if (isNaN(cc)) {
        var hi = num(cur.cloud_cover_high), md = num(cur.cloud_cover_mid), lo = num(cur.cloud_cover_low);
        if (!isNaN(hi) || !isNaN(md) || !isNaN(lo)) cc = Math.max(isNaN(hi) ? 0 : hi, isNaN(md) ? 0 : md, isNaN(lo) ? 0 : lo);
        else if (w.cover !== undefined) cc = w.cover * 100;
    }
    var sky = skyFromCloudCover(cc);
    if (w.minSky !== undefined && sky < w.minSky) sky = w.minSky;

    // --- precipitation: MEASURED amounts (per interval → per hour); the code only as a fallback
    var interval = num(cur.interval);
    var perHour = (!isNaN(interval) && interval > 0) ? 3600 / interval : 1;
    var rMm = num(cur.rain), shMm = num(cur.showers), sfCm = num(cur.snowfall), pMm = num(cur.precipitation);
    var liquid = 0, solid = 0, measured = false;
    if (!isNaN(rMm)) { liquid += Math.max(0, rMm); measured = true; }
    if (!isNaN(shMm)) { liquid += Math.max(0, shMm); measured = true; }
    if (!isNaN(sfCm)) { solid += Math.max(0, sfCm); measured = true; }
    if (!measured && !isNaN(pMm)) {                       // only the total is known
        measured = true;
        if (w.snow) solid = Math.max(0, pMm) * 0.7;       // mm of water → cm of snow (Open-Meteo ratio)
        else liquid = Math.max(0, pMm);
    }
    var precip, snowFrac;
    if (measured) {
        var li = clamp01(liquid * perHour / 8);          // 8 mm/h ≈ very heavy rain
        var si = clamp01(solid * perHour / 3);           // 3 cm/h ≈ very heavy snow
        precip = clamp01(li + si);
        snowFrac = (li + si) > 0 ? si / (li + si) : 0;
    } else {
        precip = w.precip || 0;
        snowFrac = w.snow ? 1 : 0;
    }
    if (w.snow && snowFrac < 0.8) snowFrac = 0.8;
    var hailFrac = w.hail ? 0.6 : 0;

    var storm = w.storm || 0;                            // from the code only: dry storms are possible

    // --- fog: from the code, raised by low visibility (independent of the sky)
    var fog = w.fog || 0;
    var vis = num(cur.visibility);
    if (!isNaN(vis) && vis >= 0) {
        var fv = 0;
        if (vis < 1000) fv = 0.35 + 0.65 * (1 - vis / 1000);
        else if (vis < 4000) fv = 0.35 * (4000 - vis) / 3000;
        // model visibility alone is unreliable (e.g. 160 m reported under a clear sky):
        // without a fog weather code it may only add a light haze
        if (!(w.fog > 0)) fv = Math.min(fv, 0.35);
        fog = Math.max(fog, fv);
    }

    // --- wind
    var ws = num(pick(cur, 'wind_speed_10m', 'windspeed'));
    var wsUnit = units.wind_speed_10m || units.windspeed;
    var kmh = isNaN(ws) ? NaN : Math.max(0, windToKmh(ws, wsUnit));
    var wd = num(pick(cur, 'wind_direction_10m', 'winddirection'));
    var wg = num(cur.wind_gusts_10m);
    var gkmh = isNaN(wg) ? NaN : Math.max(0, windToKmh(wg, units.wind_gusts_10m || wsUnit));

    // --- ground snow (m) and temperature
    var sd = num(cur.snow_depth);
    var t = num(cur.temperature_2m);
    var tUnit = units.temperature_2m;
    if (!isNaN(t) && (tUnit === '°F' || tUnit === 'F' || tUnit === 'fahrenheit')) t = (t - 32) * 5 / 9;

    out.sky = clamp(sky, 0, SKY_MAX);
    out.precip = precip;                                 // capped by precipCap(sky) in constrain
    out.snowFrac = clamp01(snowFrac);
    out.hailFrac = hailFrac;
    out.storm = clamp01(storm);
    out.fog = clamp01(fog);
    if (!isNaN(kmh)) out.wind = clamp01(kmh / WIND_FULL_KMH);
    if (!isNaN(wd)) out.windDir = wrapDeg(wd);
    if (!isNaN(kmh) && !isNaN(gkmh)) out.gust = clamp01((gkmh - kmh) / Math.max(kmh, 10));
    out.snowGround = !isNaN(sd) ? clamp01(sd / 0.1) : clamp01(precip * out.snowFrac * 0.5);
    if (!isNaN(t)) out.temp = t;
    return constrain(out);
}

// ---------------------------------------------------------------------------------------------
// Geocoding (Open-Meteo)

function buildGeocodeUrl(name, lang) {
    var l = (typeof lang === 'string' && /^[a-zA-Z]{2,3}$/.test(lang)) ? lang.toLowerCase() : 'fr';
    return 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(String(name || '').trim())
        + '&count=10&language=' + l + '&format=json';
}

function validLatLon(lat, lon) {
    return !isNaN(lat) && !isNaN(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function parseGeocode(json) {
    var res = [];
    if (!json || !json.results || !json.results.length) return res;
    for (var i = 0; i < json.results.length; i++) {
        var r = json.results[i];
        if (!r) continue;
        var lat = num(r.latitude), lon = num(r.longitude);
        if (!validLatLon(lat, lon)) continue;
        res.push({
            name: String(r.name || ''),
            admin1: String(r.admin1 || ''),
            country: String(r.country || ''),
            lat: lat,
            lon: lon
        });
    }
    return res;
}

// ---------------------------------------------------------------------------------------------
// IP geolocation (keyless HTTPS services, tried in order)

function ipResult(lat, lon, j) {
    lat = num(lat); lon = num(lon);
    if (!validLatLon(lat, lon) || (lat === 0 && lon === 0)) return null;
    var name = (j && (j.city || j.region || j.country)) || '';
    return { lat: lat, lon: lon, name: String(name) };
}

var IP_LOCATORS = [
    {   // https://ipwho.is/ → {success, latitude, longitude, city, region, country, ...}
        url: 'https://ipwho.is/',
        parse: function (j) {
            if (!j || j.success === false) return null;
            return ipResult(j.latitude, j.longitude, j);
        }
    },
    {   // https://get.geojs.io/v1/ip/geo.json → {latitude:"52.5", longitude:"13.4", city, region, country}
        url: 'https://get.geojs.io/v1/ip/geo.json',
        parse: function (j) {
            if (!j) return null;
            return ipResult(j.latitude, j.longitude, j);
        }
    },
    {   // https://ipinfo.io/json → {loc:"52.5,13.4", city, region, country, bogon?}
        url: 'https://ipinfo.io/json',
        parse: function (j) {
            if (!j || j.bogon || typeof j.loc !== 'string') return null;
            var parts = j.loc.split(',');
            if (parts.length !== 2) return null;
            return ipResult(parts[0], parts[1], j);
        }
    }
];

// ---------------------------------------------------------------------------------------------
// HTTP (QML XMLHttpRequest). cb(err, json) is called exactly once, including after abort().

function httpGetJson(url, cb) {
    var done = false;
    var xhr = null;
    function finish(err, json) {
        if (done) return;
        done = true;
        if (typeof cb === 'function') cb(err, json);
    }
    var handle = {
        request: null,
        abort: function () {
            if (done) return;
            finish('annulé');
            try { if (xhr) xhr.abort(); } catch (e) { /* ignore */ }
        },
        isDone: function () { return done; }
    };
    try {
        xhr = new XMLHttpRequest();
        handle.request = xhr;
        xhr.onreadystatechange = function () {
            if (done || xhr.readyState !== 4) return;
            if (xhr.status !== 200) {
                finish('HTTP ' + xhr.status);
                return;
            }
            var json;
            try {
                json = JSON.parse(xhr.responseText);
            } catch (e) {
                finish('réponse JSON invalide');
                return;
            }
            finish(null, json);
        };
        xhr.open('GET', url);
        try { xhr.setRequestHeader('Accept', 'application/json'); } catch (e2) { /* ignore */ }
        xhr.send();
    } catch (e3) {
        finish('requête impossible : ' + e3);
    }
    return handle;
}

function geocode(name, lang, cb) {
    if (!String(name || '').trim()) {
        cb(null, []);
        return { request: null, abort: function () {}, isDone: function () { return true; } };
    }
    return httpGetJson(buildGeocodeUrl(name, lang), function (err, json) {
        if (err) cb(err, null);
        else cb(null, parseGeocode(json));
    });
}

// Tries each locator in order until one yields a position. `locators` is optional (tests).
function ipLocate(cb, locators) {
    var list = locators || IP_LOCATORS;
    var i = 0, cur = null, done = false;
    function finish(err, res) {
        if (done) return;
        done = true;
        cb(err, res);
    }
    function next() {
        if (done) return;
        if (i >= list.length) {
            finish('aucun service de géolocalisation n\'a répondu', null);
            return;
        }
        var loc = list[i++];
        cur = httpGetJson(loc.url, function (err, json) {
            if (done) return;
            var r = null;
            if (!err) {
                try { r = loc.parse(json); } catch (e) { r = null; }
            }
            if (r) finish(null, r);
            else next();
        });
    }
    next();
    return {
        abort: function () {
            if (done) return;
            finish('annulé', null);
            if (cur) cur.abort();
        },
        isDone: function () { return done; }
    };
}

// ---------------------------------------------------------------------------------------------
// NOAA SWPC planetary Kp index (observed + estimated + predicted, ~3 days ahead). Fails soft.

var KP_URL = 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json';
var KP_SLOT_MS = 3 * 3600000;
var KP_KIND_RANK = { observed: 3, estimated: 2, predicted: 1 };

// "2026-11-24T00:00:00", "2026-11-24 00:00:00.000", optional Z or ±hh:mm → ms (UTC when no zone).
function parseUtcTag(s) {
    if (typeof s !== 'string') return NaN;
    var m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?\s*$/i.exec(s);
    if (!m) return NaN;
    var ms = Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0,
        m[7] ? Math.round(Number('0.' + m[7]) * 1000) : 0);
    if (m[8] && m[8].toUpperCase() !== 'Z') {
        var z = m[8].replace(':', '');
        var off = (Number(z.substr(1, 2)) * 60 + Number(z.substr(3, 2))) * 60000;
        ms -= (z.charAt(0) === '-' ? -1 : 1) * off;
    }
    return isFinite(ms) ? ms : NaN;
}

function kpEntry(tag, kp, kind) {
    var t = parseUtcTag(tag);
    var k = num(kp);
    if (isNaN(t) || isNaN(k) || k < 0 || k > 9) return null;
    return { t: t, kp: k, kind: typeof kind === 'string' ? kind : '' };
}

// json: array of objects {time_tag, kp | Kp, observed?} or legacy array of arrays with a header row
// (or the JSON text of either). → [{t: ms, kp, kind}] sorted by t, one entry per slot. Never throws.
function parseKp(json) {
    var res = [];
    try {
        if (typeof json === 'string') json = JSON.parse(json);
        if (!Array.isArray(json)) return res;
        var raw = [];
        if (json.length && Array.isArray(json[0])) {
            var head = json[0];
            var iT = -1, iK = -1, iO = -1;
            for (var h = 0; h < head.length; h++) {
                var name = String(head[h]).toLowerCase();
                if (name === 'time_tag') iT = h;
                else if (name === 'kp') iK = h;
                else if (name === 'observed') iO = h;
            }
            if (iT < 0 || iK < 0) return res;
            for (var r = 1; r < json.length; r++) {
                var row = json[r];
                if (!Array.isArray(row)) continue;
                var e = kpEntry(row[iT], row[iK], iO >= 0 ? row[iO] : '');
                if (e) raw.push(e);
            }
        } else {
            for (var i = 0; i < json.length; i++) {
                var o = json[i];
                if (!o || typeof o !== 'object') continue;
                var e2 = kpEntry(o.time_tag, o.kp !== undefined ? o.kp : o.Kp, o.observed);
                if (e2) raw.push(e2);
            }
        }
        raw.sort(function (a, b) { return a.t - b.t; });
        for (var j = 0; j < raw.length; j++) {
            var last = res.length ? res[res.length - 1] : null;
            if (last && last.t === raw[j].t) {         // duplicate slot: keep the most reliable kind
                if ((KP_KIND_RANK[raw[j].kind] || 0) >= (KP_KIND_RANK[last.kind] || 0)) res[res.length - 1] = raw[j];
            } else {
                res.push(raw[j]);
            }
        }
    } catch (err) {
        return [];
    }
    return res;
}

// Kp of the 3-hour slot containing ms, or null (no data, outside [first.t, last.t + 3 h], gap).
function kpAt(list, ms) {
    var t = num(ms);
    if (!list || !list.length || isNaN(t)) return null;
    if (t < list[0].t || t > list[list.length - 1].t + KP_SLOT_MS) return null;
    var lo = 0, hi = list.length - 1;                  // last entry with entry.t ≤ t
    while (lo < hi) {
        var m = (lo + hi + 1) >> 1;
        if (list[m].t <= t) lo = m; else hi = m - 1;
    }
    var e = list[lo];
    if (!e || t > e.t + KP_SLOT_MS) return null;
    var k = num(e.kp);
    return isNaN(k) ? null : k;
}

// Convenience: cb(err, list) exactly once; list is [] on error.
function fetchKp(cb) {
    return httpGetJson(KP_URL, function (err, json) {
        if (typeof cb !== 'function') return;
        if (err) cb(err, []);
        else cb(null, parseKp(json));
    });
}


// ---------------------------------------------------------------------------------------------
// Transition state machine

// The weather to draw: the manual weather when set, else the last live weather, else (offline or live weather
// switched off) a clear sky keeping the last known wind direction and temperature. Changes are immediate.
function createController() {
    var live = null, forced = null, lastDir = CLEAR().windDir, lastTemp = DEFAULT_TEMP;
    function setLive(v) {
        live = (v && typeof v === 'object') ? constrain(v) : null;
        if (live) { lastDir = live.windDir; lastTemp = live.temp; }
    }
    function setForced(m) {
        forced = (m && typeof m === 'object') ? fromManual(m) : null;
    }
    function tick() {
        if (forced) return copy(forced);
        if (live) return copy(live);
        var off = CLEAR();
        off.windDir = lastDir;
        off.temp = lastTemp;
        return constrain(off);
    }
    return { setLive: setLive, setForced: setForced, tick: tick };
}

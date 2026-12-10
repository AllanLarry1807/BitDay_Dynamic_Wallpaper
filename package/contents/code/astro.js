.pragma library
// BitDay — astro.js : pure astronomy (sun, moon, seasons). No network, no module state.
// All angles in degrees. Latitude north positive, longitude east positive.
// Algorithms: Meeus, "Astronomical Algorithms" (2nd ed.) low-precision solar coordinates (ch. 25),
// main periodic terms of the lunar theory (ch. 47), phase angle / bright limb (ch. 48),
// Saemundsson refraction formula (ch. 16).

var DEG = Math.PI / 180;
var RAD = 180 / Math.PI;
var DELTA_T_SEC = 69.2;        // TT - UT, good enough for 2000..2040 (sub-arcminute effect)
var AU_KM = 149597870.7;
var EARTH_RADIUS_KM = 6378.14;

// Result is always in [0, 360): x % 360 + 360 rounds to exactly 360 for tiny negative x.
function _norm360(x) { x = x % 360; if (x < 0) x += 360; return x >= 360 ? 0 : x; }
function _norm180(x) { x = _norm360(x); return x > 180 ? x - 360 : x; }
function _clamp1(x) { return x > 1 ? 1 : (x < -1 ? -1 : x); }
function _sin(x) { return Math.sin(x * DEG); }
function _cos(x) { return Math.cos(x * DEG); }

// Days since J2000.0 (UT) and Julian centuries (TT).
function _daysUT(date) { return date.getTime() / 86400000 + 2440587.5 - 2451545.0; }
function _centuriesTT(date) { return (_daysUT(date) + DELTA_T_SEC / 86400) / 36525; }

// Greenwich mean sidereal time, degrees (Meeus 12.4).
function _gmst(date) {
    var d = _daysUT(date), T = d / 36525;
    return _norm360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T);
}

// Mean obliquity of the ecliptic (degrees).
function _obliquity(T) { return 23.4392911 - 0.0130042 * T; }

// Ecliptic -> equatorial (beta, lambda, eps in degrees) -> {ra, dec} degrees.
function _eclToEq(lambda, beta, eps) {
    var sl = _sin(lambda), cl = _cos(lambda), sb = _sin(beta), cb = _cos(beta);
    var se = _sin(eps), ce = _cos(eps);
    var ra = Math.atan2(sl * ce - (sb / cb) * se, cl) * RAD;
    if (!isFinite(ra)) ra = Math.atan2(sl * ce * cb - sb * se, cl * cb) * RAD;
    var dec = Math.asin(_clamp1(sb * ce + cb * se * sl)) * RAD;
    return { ra: _norm360(ra), dec: dec };
}

// Horizontal coordinates from hour angle H, declination dec, latitude lat.
// Azimuth from north, clockwise.
function _horizontal(H, dec, lat) {
    var sH = _sin(H), cH = _cos(H), sd = _sin(dec), cd = _cos(dec), sp = _sin(lat), cp = _cos(lat);
    var alt = Math.asin(_clamp1(sp * sd + cp * cd * cH)) * RAD;
    var az = Math.atan2(-cd * sH, sd * cp - cd * cH * sp) * RAD;
    return { altitude: alt, azimuth: _norm360(az) };
}

// Atmospheric refraction (degrees) for a TRUE (geometric) altitude h (degrees).
// Saemundsson's formula (Meeus 16.4) with the zenith correction; below -1 deg it fades linearly
// to 0 at -6 deg so that the result stays finite, continuous and monotone everywhere.
function _refraction(h) {
    var hc = h < -1 ? -1 : h;
    var R = (1.02 / Math.tan((hc + 10.3 / (hc + 5.11)) * DEG) + 0.0019279) / 60;
    if (R < 0) R = 0;
    if (h < -1) R *= Math.max(0, (h + 6) / 5);
    return R;
}

// Geocentric apparent sun: {lambda (deg), ra, dec, distance (km), T}.
function _sunCoords(date) {
    var T = _centuriesTT(date);
    var L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T;
    var M = 357.52911 + 35999.05029 * T - 0.0001537 * T * T;
    var e = 0.016708634 - 0.000042037 * T - 0.0000001267 * T * T;
    var C = (1.914602 - 0.004817 * T - 0.000014 * T * T) * _sin(M)
          + (0.019993 - 0.000101 * T) * _sin(2 * M)
          + 0.000289 * _sin(3 * M);
    var trueLon = L0 + C;
    var nu = M + C;
    var Rau = 1.000001018 * (1 - e * e) / (1 + e * _cos(nu));
    var omega = 125.04 - 1934.136 * T;
    var lambda = _norm360(trueLon - 0.00569 - 0.00478 * _sin(omega));
    var eps = _obliquity(T) + 0.00256 * _cos(omega);
    var eq = _eclToEq(lambda, 0, eps);
    return { lambda: lambda, ra: eq.ra, dec: eq.dec, distance: Rau * AU_KM, T: T };
}

// Sun state without refraction: {altitude (geometric), azimuth, hourAngle (-180..180), dec, ra}.
function _sunTrue(date, lat, lon) {
    var s = _sunCoords(date);
    var H = _norm180(_gmst(date) + lon - s.ra);
    var hz = _horizontal(H, s.dec, lat);
    return { altitude: hz.altitude, azimuth: hz.azimuth, hourAngle: H, dec: s.dec, ra: s.ra };
}

// Lunar periodic terms (Meeus tables 47.A / 47.B, largest terms).
// [D, M, M', F, sigma_l (1e-6 deg), sigma_r (1e-3 km)]
var _MOON_LR = [
    [0, 0, 1, 0, 6288774, -20905355],
    [2, 0, -1, 0, 1274027, -3699111],
    [2, 0, 0, 0, 658314, -2955968],
    [0, 0, 2, 0, 213618, -569925],
    [0, 1, 0, 0, -185116, 48888],
    [0, 0, 0, 2, -114332, -3149],
    [2, 0, -2, 0, 58793, 246158],
    [2, -1, -1, 0, 57066, -152138],
    [2, 0, 1, 0, 53322, -170733],
    [2, -1, 0, 0, 45758, -204586],
    [0, 1, -1, 0, -40923, -129620],
    [1, 0, 0, 0, -34720, 108743],
    [0, 1, 1, 0, -30383, 104755],
    [2, 0, 0, -2, 15327, 10321],
    [0, 0, 1, 2, -12528, 0],
    [0, 0, 1, -2, 10980, 79661],
    [4, 0, -1, 0, 10675, -34782],
    [0, 0, 3, 0, 10034, -23210],
    [4, 0, -2, 0, 8548, -21636],
    [2, 1, -1, 0, -7888, 24208],
    [2, 1, 0, 0, -6766, 30824],
    [1, 0, -1, 0, -5163, -8379],
    [1, 1, 0, 0, 4987, -16675],
    [2, -1, 1, 0, 4036, -12831],
    [2, 0, 2, 0, 3994, -10445],
    [4, 0, 0, 0, 3861, -11650],
    [2, 0, -3, 0, 3665, 14403],
    [0, 1, -2, 0, -2689, -7003],
    [2, 0, -1, 2, -2602, 0],
    [2, -1, -2, 0, 2390, 10056],
    [1, 0, 1, 0, -2348, 6322],
    [2, -2, 0, 0, 2236, -9884]
];
// [D, M, M', F, sigma_b (1e-6 deg)]
var _MOON_B = [
    [0, 0, 0, 1, 5128122],
    [0, 0, 1, 1, 280602],
    [0, 0, 1, -1, 277693],
    [2, 0, 0, -1, 173237],
    [2, 0, -1, 1, 55413],
    [2, 0, -1, -1, 46271],
    [2, 0, 0, 1, 32573],
    [0, 0, 2, 1, 17198],
    [2, 0, 1, -1, 9266],
    [0, 0, 2, -1, 8822],
    [2, -1, 0, -1, 8216],
    [2, 0, -2, -1, 4324],
    [2, 0, 1, 1, 4200],
    [2, 1, 0, -1, -3359],
    [2, -1, -1, 1, 2463],
    [2, -1, 0, 1, 2211],
    [2, -1, -1, -1, 2065],
    [0, 1, -1, -1, -1870],
    [4, 0, -1, -1, 1828],
    [0, 1, 0, 1, -1794],
    [0, 0, 0, 3, -1749],
    [0, 1, -1, 1, -1565],
    [1, 0, 0, 1, -1491],
    [0, 1, 1, 1, -1475],
    [0, 1, 1, -1, -1410],
    [0, 1, 0, -1, -1344]
];

// Geocentric moon: {lambda, beta (deg, mean equinox of date), distance (km), ra, dec}.
function _moonCoords(date) {
    var T = _centuriesTT(date);
    var Lp = 218.3164477 + 481267.88123421 * T - 0.0015786 * T * T;
    var D = 297.8501921 + 445267.1114034 * T - 0.0018819 * T * T;
    var M = 357.5291092 + 35999.0502909 * T - 0.0001536 * T * T;
    var Mp = 134.9633964 + 477198.8675055 * T + 0.0087414 * T * T;
    var F = 93.2720950 + 483202.0175233 * T - 0.0036539 * T * T;
    var A1 = 119.75 + 131.849 * T, A2 = 53.09 + 479264.290 * T, A3 = 313.45 + 481266.484 * T;
    var E = 1 - 0.002516 * T - 0.0000074 * T * T;
    var sl = 0, sr = 0, sb = 0, i, t, arg, k;
    for (i = 0; i < _MOON_LR.length; i++) {
        t = _MOON_LR[i];
        arg = t[0] * D + t[1] * M + t[2] * Mp + t[3] * F;
        k = Math.abs(t[1]) === 1 ? E : (Math.abs(t[1]) === 2 ? E * E : 1);
        sl += t[4] * k * _sin(arg);
        sr += t[5] * k * _cos(arg);
    }
    for (i = 0; i < _MOON_B.length; i++) {
        t = _MOON_B[i];
        arg = t[0] * D + t[1] * M + t[2] * Mp + t[3] * F;
        k = Math.abs(t[1]) === 1 ? E : (Math.abs(t[1]) === 2 ? E * E : 1);
        sb += t[4] * k * _sin(arg);
    }
    sl += 3958 * _sin(A1) + 1962 * _sin(Lp - F) + 318 * _sin(A2);
    sb += -2235 * _sin(Lp) + 382 * _sin(A3) + 175 * _sin(A1 - F) + 175 * _sin(A1 + F)
          + 127 * _sin(Lp - Mp) - 115 * _sin(Lp + Mp);
    var lambda = _norm360(Lp + sl / 1e6);
    var beta = sb / 1e6;
    var dist = 385000.56 + sr / 1000;
    var eq = _eclToEq(lambda, beta, _obliquity(T));
    return { lambda: lambda, beta: beta, distance: dist, ra: eq.ra, dec: eq.dec };
}

// ------------------------------------------------------------------ public API

// {altitude, azimuth}: azimuth from north clockwise, altitude with standard refraction.
function sunPosition(date, lat, lon) {
    var s = _sunTrue(date, lat, lon);
    return { altitude: s.altitude + _refraction(s.altitude), azimuth: s.azimuth };
}

// {altitude (topocentric, refracted), azimuth, distance km, parallacticAngle}.
function moonPosition(date, lat, lon) {
    var m = _moonCoords(date);
    var H = _norm180(_gmst(date) + lon - m.ra);
    var hz = _horizontal(H, m.dec, lat);
    var parallax = Math.asin(_clamp1(EARTH_RADIUS_KM / m.distance)) * RAD;
    var h = hz.altitude - parallax * _cos(hz.altitude);
    h += _refraction(h);
    var q = Math.atan2(_sin(H) * _cos(lat), _sin(lat) * _cos(m.dec) - _cos(lat) * _sin(m.dec) * _cos(H)) * RAD;
    return { altitude: h, azimuth: hz.azimuth, distance: m.distance, parallacticAngle: q };
}

// {fraction 0..1, phase (0 new, .25 first quarter, .5 full, .75 last quarter), angle (deg)}.
// phase is the elongation in ecliptic longitude / 360 (the definition of the quarter instants).
// angle = position angle of the bright limb's midpoint, measured from north towards east, 0..360.
function moonIllumination(date) {
    var s = _sunCoords(date), m = _moonCoords(date);
    var cosPsi = _clamp1(_cos(m.beta) * _cos(m.lambda - s.lambda));
    var psi = Math.acos(cosPsi);
    var i = Math.atan2(s.distance * Math.sin(psi), m.distance - s.distance * cosPsi);
    var fraction = (1 + Math.cos(i)) / 2;
    var phase = _norm360(m.lambda - s.lambda) / 360;
    var dRa = s.ra - m.ra;
    var angle = Math.atan2(_cos(s.dec) * _sin(dRa),
                           _sin(s.dec) * _cos(m.dec) - _cos(s.dec) * _sin(m.dec) * _cos(dRa)) * RAD;
    return { fraction: fraction, phase: phase >= 1 ? 0 : phase, angle: _norm360(angle) };
}

// {maxAlt, minAlt, noon (Date of the solar noon nearest to date), hourAngle (-180..180), morning}.
// maxAlt = refracted sun altitude at that noon; minAlt = refracted sun altitude at the lower transit
// on the same side of noon as date (noon - 12 h in the morning, noon + 12 h in the afternoon).
// So minAlt is continuous at solar midnight, where the sun actually reaches it (the renderer's
// darkest keyframe), and only jumps at solar noon, where it is irrelevant.
function solarDay(date, lat, lon) {
    var t = date.getTime();
    var H = _sunTrue(date, lat, lon).hourAngle;
    var noonMs = t - H / 360 * 86400000;
    for (var k = 0; k < 3; k++) {
        var h2 = _sunTrue(new Date(noonMs), lat, lon).hourAngle;
        noonMs -= h2 / 360 * 86400000;
    }
    var noon = new Date(Math.round(noonMs));
    var maxAlt = sunPosition(noon, lat, lon).altitude;
    var minAlt = sunPosition(new Date(noonMs + (H < 0 ? -43200000 : 43200000)), lat, lon).altitude;
    return { maxAlt: maxAlt, minAlt: minAlt, noon: noon, hourAngle: H, morning: H < 0 };
}

// Astronomical seasons with cosine cross-fades of +-18 days around equinoxes/solstices.
var _SEASON_NAMES = ['spring', 'summer', 'autumn', 'winter'];
var _SEASON_FADE_DAYS = 18;
function seasonWeights(date, lat) {
    var t = date.getTime();
    var lam = _sunCoords(date).lambda;
    if (!isFinite(lam)) return { spring: 0, summer: 1, autumn: 0, winter: 0 };   // invalid Date
    var l1 = _sunCoords(new Date(t - 86400000)).lambda, l2 = _sunCoords(new Date(t + 86400000)).lambda;
    var rate = _norm360(l2 - l1) / 2;                       // deg per day (~0.95..1.02)
    if (!(rate > 0.5 && rate < 1.5)) rate = 0.9856;
    if (lat < 0) lam = _norm360(lam + 180);                 // southern hemisphere: half a year shift
    var idx = Math.floor(lam / 90) % 4;
    var sinceStart = (lam - idx * 90) / rate;               // days since start of season (>= 0)
    var untilEnd = ((idx + 1) * 90 - lam) / rate;           // days until end of season (> 0)
    var w = { spring: 0, summer: 0, autumn: 0, winter: 0 };
    var F = _SEASON_FADE_DAYS, x, wNew;
    if (sinceStart < F) {
        x = sinceStart + F;                                 // 0..2F across the boundary
        wNew = 0.5 - 0.5 * Math.cos(Math.PI * x / (2 * F));
        w[_SEASON_NAMES[idx]] = wNew;
        w[_SEASON_NAMES[(idx + 3) % 4]] += 1 - wNew;
    } else if (untilEnd < F) {
        x = F - untilEnd;                                   // 0..F before the boundary
        wNew = 0.5 - 0.5 * Math.cos(Math.PI * x / (2 * F));
        w[_SEASON_NAMES[(idx + 1) % 4]] = wNew;
        w[_SEASON_NAMES[idx]] += 1 - wNew;
    } else {
        w[_SEASON_NAMES[idx]] = 1;
    }
    return w;
}

// Fallback location from the local timezone offset.
function approxLocationFromTimezone(date) {
    // standard-time offset (the larger of January/July offsets), so daylight saving time does not
    // shift the fallback longitude by 15 degrees in summer
    var off = NaN;
    if (typeof date.getFullYear === 'function') {
        var y = date.getFullYear();
        off = Math.max(new Date(y, 0, 1).getTimezoneOffset(), new Date(y, 6, 1).getTimezoneOffset());
    }
    if (!isFinite(off)) off = date.getTimezoneOffset();
    var lon = isFinite(off) ? -off / 4 : 0;
    if (lon > 180) lon = 180;
    if (lon < -180) lon = -180;
    return { lat: 46, lon: lon };
}

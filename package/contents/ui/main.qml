import QtQuick
import QtQuick.Window
import org.kde.plasma.plasmoid
import "../code/data.js" as Data
import "../code/assets.js" as Assets
import "../code/renderer.js" as Renderer
import "../code/astro.js" as Astro
import "../code/weather.js" as Weather
import "../code/vegetation.js" as Vegetation
import "../code/clouds.js" as Clouds
import "../code/events.js" as Events
import "../code/particles.js" as Particles
import "../code/scene.js" as Scene

// BitDay dynamic wallpaper (the header of contents/code/scene.js describes the scene contract).
//
// Per displayed minute the scene is prepared in pure JS by scene.js in stages (beginMinute / stepMinute), one stage
// per event-loop slice (Qt.callLater chain), then its rasters (background, fog, trees, aurora, the nimbostratus deck
// and the cloud sprites whose key changed) are converted to ImageData one per slice and the new minute is switched on
// in one frame. Between minutes everything that moves is a pre-painted canvas moved by the scene graph (x / opacity):
//   * clouds: one canvas per cloud sprite (Repeater slots keyed by the sprite id), painted only when its key changes,
//     placed at whole internal pixels from Scene.frameState (F.clouds); the deck is two tiles scrolled by x and
//     cross-faded when its raster changes; opacity changes (weather changes) are eased by the scene graph;
//   * ONE animation timer: it sleeps until the next whole-pixel cloud step (Scene.nextCloudStep: about 1 s at
//     30 km/h, ~30 s in calm air), 15 fps while rain / snow / hail fall (or particles fly in a strong wind), 10 fps for
//     breeze particles, swaying trees, aurora and meteors in flight;
//     it stops when nothing moves, when Animations is off or when the wallpaper is hidden.
// Sprite rasters of clouds entering the screen run one per event-loop slice (work queue).
// Every canvas has width = canvasSize = internal pixels (Qt Canvas backing stores are logical-size): the whole layer
// stack lives in `world`, an item of internal-pixel size scaled by pscale / dpr, so one art pixel is exactly pscale
// device pixels at any DPR, and every sprite is placed at whole internal pixels.
// Software scene graph (no GPU): particles run at 10 fps instead of 15 (each frame is a full-window CPU rasterisation).
// Animations off: Scene.composite() once per minute into the background canvas, every other layer hidden.
WallpaperItem {
    id: root

    // ---------------------------------------------------------------- settings
    readonly property var cfg: root.configuration
    // work in device pixels so that one art pixel is always an integer number of screen pixels
    readonly property real dpr: Screen.devicePixelRatio > 0 ? Screen.devicePixelRatio : 1
    readonly property int physW: Math.max(1, Math.round(width * dpr))
    readonly property int physH: Math.max(1, Math.round(height * dpr))
    readonly property int pscale: Math.max(1, Math.round(Math.min(physW, physH) / 270))
    readonly property int iw: Math.max(1, Math.ceil(physW / pscale))
    readonly property int ih: Math.max(1, Math.ceil(physH / pscale))
    readonly property int horizonY: Math.max(1, ih - 58)
    // Canvas backing stores are the item size × the window DPR: at DPR 2 a 480×270 canvas paints 960×540 pixels. The
    // canvases repainted every frame (particles, meteors, bolts) are therefore items of internal size / cdpr scaled up
    // by cdpr that draw under a 1 / cdpr transform (in internal pixels), so their backing store is exactly internal-size
    // (integer DPR only; at a fractional DPR the world layer resamples anyway). cdim(n) = n rounded up to a multiple of
    // cdpr (internal px).
    readonly property int cdpr: (dpr === Math.floor(dpr) && dpr > 1) ? dpr : 1
    function cdim(n) { return Math.ceil(n / cdpr) * cdpr; }
    readonly property bool forceTimeEnabled: !!cfg.ForceTimeEnabled
    readonly property int forceTime: cfg.ForceTime || 0
    readonly property string forceSeason: cfg.ForceSeason || ""
    readonly property bool forceAurora: !!cfg.ForceAurora
    readonly property bool forceMeteors: !!cfg.ForceMeteors
    readonly property bool weatherEnabled: cfg.WeatherEnabled === undefined ? true : !!cfg.WeatherEnabled
    readonly property bool showVegetation: cfg.ShowVegetation === undefined ? true : !!cfg.ShowVegetation
    readonly property bool animations: cfg.Animations === undefined ? true : !!cfg.Animations
    readonly property int locationMode: cfg.LocationMode || 0
    readonly property real manualLat: cfg.Latitude || 0
    readonly property real manualLon: cfg.Longitude || 0
    // weather: 0 = live (internet), 1 = manual (settings steps → Weather.manualFromSteps; the sky level caps the
    // precipitation and storm steps). Weather changes are immediate (no transition time).
    readonly property int weatherMode: cfg.WeatherMode || 0
    readonly property var manualSpec: Weather.manualFromSteps({
        sky: num(cfg.ManualSkyLevel, 1), precip: num(cfg.ManualPrecipLevel, 0), precipType: cfg.ManualPrecipType || "rain",
        wind: num(cfg.ManualWindLevel, 1), windFrom: cfg.ManualWindFrom || "west",
        fog: num(cfg.ManualFogLevel, 0), storm: num(cfg.ManualStormLevel, 0)
    })
    // what the controller is forced to: the manual spec, or null (live weather)
    readonly property var forcedSpec: weatherMode === 1 ? manualSpec : null
    readonly property bool liveWeather: forcedSpec === null

    readonly property bool softwareSG: GraphicsInfo.api === GraphicsInfo.Software

    // ---------------------------------------------------------------- state
    property var assets: null
    property var controller: null        // created once (a binding here would be re-created on changes)
    property var mods: null
    property var sceneState: null        // Scene.createState(): cloud drift, palette hysteresis, composite sprite cache
    property var curM: null              // minute on screen
    property var job: null               // minute being prepared
    property bool jobDirty: false
    property var pub: null               // minute being uploaded {M, tasks, ...}
    property var scene: null             // last scene parameters
    property var weatherNow: Weather.CLEAR()
    property var kpList: []
    property var pendingRequest: null
    property var kpRequest: null
    property var ipRequest: null
    property bool ipTried: false
    property double lastSimMinute: -1    // minute currently on screen
    property double lastWallMinute: -1   // real minute of the last minute job
    property double lastClockWall: 0
    // animation scheduling
    property bool needAnim: false
    property int animInterval: 1000
    property var lastD: null             // whole-pixel cloud drift applied to the cloud items
    property var lastClouds: []          // the last F.clouds
    property var work: []                // sprite rasters, one per event-loop slice
    property bool pumping: false
    property var idToSlot: ({})          // cloud sprite id -> slot index
    property var ghosts: ({})            // slot index -> {x0, D0, f, until}: a cloud leaving the list mid-screen fades out
    property var treeKeys: []
    property int deckCur: -1             // deck tile pair holding the newest deck raster

    readonly property var seasons: ["spring", "summer", "autumn", "winter"]
    readonly property bool onScreen: root.visible && root.Window.window !== null
                                     && root.Window.visibility !== Window.Hidden && root.Window.visibility !== Window.Minimized
    readonly property bool animRunning: animations && onScreen && needAnim && curM !== null

    function num(v, d) { var n = Number(v); return (v === undefined || v === null || v === "" || !isFinite(n)) ? d : n; }

    onForceTimeEnabledChanged: requestMinute()
    onForceTimeChanged: requestMinute()
    onForceSeasonChanged: requestMinute()
    onForceAuroraChanged: requestMinute()
    onForceMeteorsChanged: requestMinute()
    onShowVegetationChanged: requestMinute()
    onAnimationsChanged: requestMinute()
    onForcedSpecChanged: Qt.callLater(applyForced)
    onWeatherEnabledChanged: { refetchSoon(); kpSoon(); }
    onLocationModeChanged: { ipTried = false; locate(); refetchSoon(); requestMinute(); }
    onManualLatChanged: { refetchSoon(); requestMinute(); }
    onManualLonChanged: { refetchSoon(); requestMinute(); }
    onIwChanged: requestMinute()
    onIhChanged: requestMinute()
    onOnScreenChanged: if (onScreen) requestMinute()

    Component.onCompleted: {
        controller = Weather.createController();   // immediate weather changes
        controller.setForced(forcedSpec);
        sceneState = Scene.createState();
        mods = { Renderer: Renderer, Clouds: Clouds, Events: Events, Particles: Particles,
                 Vegetation: Vegetation, Weather: Weather };
        Qt.callLater(init);
    }

    function init() {
        try {
            // layers are decoded once per plasmashell and shared by every screen
            assets = Renderer.sharedAssets(Data.DATA, Assets.decodeAll);
        } catch (e) {
            console.warn("BitDay: cannot decode the layers:", e);
            return;
        }
        locate();
        fetchWeather();
        fetchKp();
        requestMinute();
    }

    // manual weather from the settings, or live weather (immediate)
    function applyForced() {
        if (!controller) return;
        controller.setForced(forcedSpec);
        if (liveWeather) refetchSoon();
        else { abortPending(); weatherTimer.stop(); }
        requestMinute();
    }

    // ---------------------------------------------------------------- time (local clock only)
    // a forced time replaces the local hour and minute (the date stays the real one)
    function simDate() {
        var d = new Date();
        if (forceTimeEnabled) d.setHours(Math.floor(forceTime / 60), forceTime % 60, 0, 0);
        return d;
    }

    // one wall-clock check every few seconds: a new minute is prepared exactly when the displayed minute changes,
    // and suspend/resume is noticed (QML timers do not run while the machine sleeps)
    Timer {
        id: clockTimer
        interval: 2000
        repeat: true
        running: root.assets !== null
        onTriggered: {
            var now = Date.now();
            var resumed = root.lastClockWall > 0 && now - root.lastClockWall > interval + 60000;
            root.lastClockWall = now;
            if (resumed) { root.refetchSoon(); root.kpSoon(); }
            // a new minute when the displayed minute changes, and every real minute too (with a forced time the
            // simulated minute is frozen but the weather and the wind phase keep moving)
            var m = Math.floor(root.simDate().getTime() / 60000), wm = Math.floor(Date.now() / 60000);
            if (m !== root.lastSimMinute || wm !== root.lastWallMinute) root.requestMinute();
        }
    }

    // ---------------------------------------------------------------- location
    function location(date) {
        if (locationMode === 1 && (manualLat !== 0 || manualLon !== 0)) return { lat: manualLat, lon: manualLon };
        if (cfg.HasCachedLocation) return { lat: cfg.CachedLatitude, lon: cfg.CachedLongitude };
        return Astro.approxLocationFromTimezone(date);
    }
    function locate() {
        if (locationMode !== 0 || ipTried) return;
        ipTried = true;
        ipTimeout.restart();
        ipRequest = Weather.ipLocate(function (err, loc) {
            ipTimeout.stop();
            ipRequest = null;
            if (err || !loc) { ipRetry.restart(); return; }
            root.configuration.CachedLatitude = loc.lat;
            root.configuration.CachedLongitude = loc.lon;
            root.configuration.CachedLocationName = loc.name || "";
            root.configuration.HasCachedLocation = true;
            root.configuration.writeConfig();
            refetchSoon();
            requestMinute();
        });
    }
    Timer { id: ipTimeout; interval: 60000; onTriggered: { var r = root.ipRequest; root.ipRequest = null; if (r) { try { r.abort(); } catch (e) {} } } }
    Timer { id: ipRetry; interval: 15 * 60 * 1000; onTriggered: { root.ipTried = false; root.locate(); } }

    // ---------------------------------------------------------------- weather (network optional)
    function abortPending() {
        var r = pendingRequest;
        pendingRequest = null;               // first, so the abort callback is recognised as stale
        timeoutTimer.stop();
        if (r) { try { r.abort(); } catch (e) {} }
    }
    // settings / location changes: coalesce (Latitude and Longitude arrive one after the other)
    function refetchSoon() { abortPending(); Qt.callLater(fetchWeather); }
    function fetchWeather() {
        if (!controller) return;
        if (!liveWeather) {                  // manual / forced weather: no request at all
            abortPending();
            weatherTimer.stop();
            return;
        }
        if (!weatherEnabled) {
            abortPending();
            weatherTimer.stop();
            controller.setLive(null);     // no live weather: clear sky
            requestMinute();
            return;
        }
        if (pendingRequest && !(pendingRequest.isDone && pendingRequest.isDone())) return;
        var loc = location(new Date(Date.now()));
        var handle = null;
        timeoutTimer.restart();
        handle = Weather.httpGetJson(Weather.buildForecastUrl(loc.lat, loc.lon), function (err, json) {
            if (handle !== null && root.pendingRequest !== handle) return;   // stale or aborted on purpose
            timeoutTimer.stop();
            root.pendingRequest = null;
            if (!root.weatherEnabled || !root.liveWeather) return;
            var vec = null;
            // snapped to the settings steps: real weather looks like one position of the sliders
            if (!err && json) { try { vec = Weather.snapToSteps(Weather.fromOpenMeteo(json)); } catch (e) { vec = null; } }
            root.controller.setLive(vec);   // null = offline -> clear sky
            weatherTimer.interval = vec ? 10 * 60 * 1000 : 3 * 60 * 1000;
            weatherTimer.restart();
            root.requestMinute();
        });
        if (handle && handle.isDone && handle.isDone()) pendingRequest = null;   // failed synchronously
        else pendingRequest = handle;
    }
    Timer { id: timeoutTimer; interval: 20000; onTriggered: root.abortPendingAsOffline() }
    function abortPendingAsOffline() {
        var r = pendingRequest;
        if (!r) return;
        try { r.abort(); } catch (e) {}            // the callback reports the error -> offline
    }
    Timer { id: weatherTimer; interval: 10 * 60 * 1000; repeat: false; onTriggered: root.fetchWeather() }

    // ---------------------------------------------------------------- NOAA Kp index (aurora), fails soft
    // One request per hour (no personal data in it). On failure the last list is kept (kpAt returns null once the
    // list no longer covers the displayed time -> no aurora).
    function abortKp() {
        var r = kpRequest;
        kpRequest = null;
        kpTimeout.stop();
        if (r) { try { r.abort(); } catch (e) {} }
    }
    function kpSoon() { abortKp(); Qt.callLater(fetchKp); }
    function fetchKp() {
        if (!weatherEnabled) { abortKp(); kpTimer.stop(); return; }
        if (kpRequest && !(kpRequest.isDone && kpRequest.isDone())) return;
        var handle = null;
        kpTimeout.restart();
        handle = Weather.fetchKp(function (err, list) {
            if (handle !== null && root.kpRequest !== handle) return;     // stale or aborted on purpose
            kpTimeout.stop();
            root.kpRequest = null;
            if (!err && list && list.length) root.kpList = list;
            kpTimer.interval = (!err && list && list.length) ? 60 * 60 * 1000 : 15 * 60 * 1000;
            kpTimer.restart();
        });
        if (handle && handle.isDone && handle.isDone()) kpRequest = null;
        else kpRequest = handle;
    }
    Timer { id: kpTimeout; interval: 30000; onTriggered: { var r = root.kpRequest; if (r) { try { r.abort(); } catch (e) {} } } }
    Timer { id: kpTimer; interval: 60 * 60 * 1000; repeat: false; onTriggered: root.fetchKp() }

    // ---------------------------------------------------------------- scene parameters
    function buildScene(date) {
        var loc = location(date);
        var sun = Astro.sunPosition(date, loc.lat, loc.lon);
        var day = Astro.solarDay(date, loc.lat, loc.lon);
        var moon = Astro.moonPosition(date, loc.lat, loc.lon);
        var ill = Astro.moonIllumination(date);
        var season;
        if (seasons.indexOf(forceSeason) >= 0) {
            season = { spring: 0, summer: 0, autumn: 0, winter: 0 };
            season[forceSeason] = 1;
        } else {
            season = Astro.seasonWeights(date, loc.lat);
        }
        weatherNow = controller.tick();
        var kp = Weather.kpAt(kpList, date.getTime());
        return {
            sunAlt: sun.altitude, sunAz: sun.azimuth, maxAlt: day.maxAlt, minAlt: day.minAlt,
            morning: day.morning, hourAngle: day.hourAngle,
            moonAlt: moon.altitude, moonAz: moon.azimuth, moonFraction: ill.fraction,
            // bright limb on screen: position angle of the bright limb relative to the zenith
            moonLimbAngle: -(ill.angle - moon.parallacticAngle),
            facingSouth: loc.lat >= 0, season: season, weather: weatherNow,
            minutes: Math.floor(date.getTime() / 60000), seed: 7,
            date: date.getTime(), lat: loc.lat, lon: loc.lon, kp: kp,
            forceAurora: forceAurora, forceMeteors: forceMeteors,
            vegetation: showVegetation ? Vegetation.paintVegetation : null
        };
    }

    // ---------------------------------------------------------------- per-minute pipeline (staged)
    function requestMinute() {
        if (!assets || !controller) return;
        if (job || pub) { jobDirty = true; return; }       // one minute at a time; coalesce
        Qt.callLater(startMinute);
    }
    function startMinute() {
        if (!assets || job || pub) return;
        jobDirty = false;
        var date = simDate();
        lastSimMinute = Math.floor(date.getTime() / 60000);
        lastWallMinute = Math.floor(Date.now() / 60000);
        var P = buildScene(date);
        scene = P;
        try {
            job = Scene.beginMinute(mods, assets, sceneState, P, iw, ih, Date.now());
        } catch (e) {
            console.warn("BitDay: minute failed:", e);
            job = null;
            return;
        }
        Qt.callLater(stepJob);
    }
    function stepJob() {
        var J = job;
        if (!J) return;
        var done = false;
        try {
            done = Scene.stepMinute(J);
        } catch (e) {
            console.warn("BitDay: minute stage failed:", e);
            job = null;
            if (jobDirty) requestMinute();
            return;
        }
        if (!done) { Qt.callLater(stepJob); return; }
        job = null;
        publish(J.M);
    }

    // convert the minute's rasters to ImageData (one per slice), then switch everything on in one frame
    function publish(M) {
        var tasks = [];
        var P = { M: M, tasks: tasks, bg: null, fog: null, bow: null, trees: [], aurora: [], comp: null, deck: null, sprites: {} };
        if (!animations) {
            // animations off: the full frame in the exact z-order, once per minute, composed at the first instant of the
            // minute outside a lightning flash (else a white veil / bolt stays frozen). The cloud rasters are computed one
            // per slice first, into the scene state's sprite cache that composite() reads.
            var tc = Scene.staticInstant(M, M.t0);
            Scene.cloudList(M, Scene.pixDrift(M, tc)).forEach(function (c) {
                tasks.push(function () { Scene.cacheSprite(M, root.sceneState, c.id, c.key); });
            });
            tasks.push(function () {
                var out = new Uint8ClampedArray(M.W * M.H * 4);
                Scene.composite(M, root.sceneState, tc, out);
                P.comp = out;
            });
            tasks.push(function () { P.bg = makeImage(P.comp, M.W, M.H, false); P.comp = null; });
        } else {
            tasks.push(function () { P.bg = makeImage(M.bg, M.W, M.H, false); });
            tasks.push(function () { P.fog = M.fog ? makeImage(M.fog, M.W, M.H, true) : null; });
            tasks.push(function () { P.bow = M.bow ? makeImage(M.bow, M.W, M.L.horizonY, true) : null; });
            M.trees.forEach(function (tr, i) {
                tasks.push(function () {
                    if (root.treeKeys[i] === tr.key && treeRep.itemAt(i) && treeRep.itemAt(i).cv.img) { P.trees[i] = null; return; }
                    P.trees[i] = treeImage(tr);
                });
            });
            M.auroraSprites.forEach(function (a, i) {
                tasks.push(function () { P.aurora[i] = makeImage(a.buf, a.w, a.h, true); });
            });
            if (M.deck) tasks.push(function () {
                var dp = deckCur >= 0 ? deckPair(deckCur) : null;
                if (dp && dp.key === M.deck.key && dp.w === M.deck.w && dp.visible && !dp.fadingOut) return;
                P.deck = { img: makeImage(M.deck.buf, M.deck.w, M.deck.h, true), key: M.deck.key, w: M.deck.w, h: M.deck.h };
            });
            // the new minute's sprites whose raster changed (palette / light bucket) are switched with the minute
            Scene.cloudList(M, Scene.pixDrift(M, Date.now())).forEach(function (c) {
                tasks.push(function () {
                    var s = root.idToSlot[c.id];
                    if (s !== undefined && cloudRep.itemAt(s).key === c.key) return;
                    P.sprites[c.id] = spriteImage(M, c.id, c.key);
                });
            });
        }
        pub = P;
        Qt.callLater(runPublish);
    }
    function runPublish() {
        var P = pub;
        if (!P) return;
        if (P.tasks.length) {
            var task = P.tasks.shift();
            try { task(); } catch (e) { console.warn("BitDay: upload failed:", e); }
            Qt.callLater(runPublish);
            return;
        }
        flip(P);
    }
    function flip(P) {
        var M = P.M, first = curM === null, i;
        pub = null;
        curM = M;
        bgCanvas.img = P.bg; bgCanvas.requestPaint();
        if (animations) {
            fogCanvas.img = P.fog; fogCanvas.requestPaint();
            bowCanvas.img = P.bow; bowCanvas.requestPaint();
            root.treeCount = M.trees.length;
            var keys = [];
            for (i = 0; i < M.trees.length; i++) {
                var tr = M.trees[i], it = treeRep.itemAt(i);
                keys.push(tr.key);
                if (!it) continue;
                it.x = tr.x; it.y = tr.y; it.width = tr.w; it.height = tr.h; it.z = i;
                it.fh = tr.h; it.nf = tr.frames.length;
                if (P.trees[i]) { it.cv.img = P.trees[i]; it.cv.requestPaint(); }
            }
            treeKeys = keys;
            root.auroraCount = M.auroraSprites.length;
            for (i = 0; i < M.auroraSprites.length; i++) {
                var a = M.auroraSprites[i], ac = auroraRep.itemAt(i);
                if (!ac) continue;
                ac.y = a.y; ac.width = a.w; ac.height = a.h; ac.img = P.aurora[i]; ac.requestPaint();
            }
            // unused slots: drop the raster (never assign `visible`, it would break the delegate's binding on auroraCount)
            for (i = M.auroraSprites.length; i < 4; i++) if (auroraRep.itemAt(i)) auroraRep.itemAt(i).img = null;
            flipDeck(M, P.deck, first);
            lastD = null;                                   // the cloud items are re-placed now
            var D = Scene.pixDrift(M, Date.now());
            applyClouds(M, { drift: D, clouds: Scene.cloudList(M, D), deck: Scene.deckState(M, D) }, P.sprites, first);
            tick();
        } else {
            fogCanvas.img = null;
            bowCanvas.img = null;
            hideAnimated();
            needAnim = false;
        }
        if (jobDirty) requestMinute();
    }

    // ---------------------------------------------------------------- ImageData helpers (the only byte copies)
    // A blank (transparent) w × h ImageData. NOT ctx.createImageData(w, h): in Qt 6.12 (KDE neon, Plasma 6.8) it
    // registers 0 bytes with the JS garbage collector but unregisters w × h × 4 bytes when the object is collected. The
    // GC's unmanaged-heap counter then drifts below zero and wraps around (size_t), after which the engine runs a full
    // collection on EVERY allocation, forever: plasmashell's main thread is pinned at 100 % and the whole desktop
    // freezes. getImageData() on the never-painted 1 × 1 factory canvas returns a transparent w × h image (the area
    // outside the canvas is zero-filled) whose memory is registered and unregistered symmetrically. createImageData()
    // stays as a fallback when pixel readback is unavailable.
    function blankImage(ctx, w, h) {
        var img = null;
        try { img = ctx.getImageData(0, 0, w, h); } catch (e) { img = null; }
        if (!img || !img.data || img.data.length !== w * h * 4) img = ctx.createImageData(w, h);
        return img;
    }
    function makeImage(buf, w, h, sparse) {
        if (!buf || w <= 0 || h <= 0) return null;
        var ctx = factory.getContext("2d");
        if (!ctx) return null;
        var img = blankImage(ctx, w, h), d = img.data, n = w * h * 4, o;
        if (sparse) {                       // RGBA with transparent areas: ImageData starts transparent black
            for (o = 0; o < n; o += 4) {
                var a = buf[o + 3];
                if (a) { d[o] = buf[o]; d[o + 1] = buf[o + 1]; d[o + 2] = buf[o + 2]; d[o + 3] = a; }
            }
        } else {
            for (o = 0; o < n; o++) d[o] = buf[o];
        }
        return img;
    }
    function treeImage(tr) {              // all sway frames stacked vertically
        var ctx = factory.getContext("2d");
        if (!ctx) return null;
        var nf = tr.frames.length, fsz = tr.w * tr.h * 4, img = blankImage(ctx, tr.w, tr.h * nf), d = img.data;
        for (var f = 0; f < nf; f++) {
            var src = tr.frames[f], base = f * fsz;
            for (var o = 0; o < fsz; o += 4) {
                var a = src[o + 3];
                if (a) { d[base + o] = src[o]; d[base + o + 1] = src[o + 1]; d[base + o + 2] = src[o + 2]; d[base + o + 3] = a; }
            }
        }
        return img;
    }
    function spriteImage(M, id, key) {
        var sp = Scene.cloudSprite(M, id, key);
        if (!sp || !sp.buf) return null;
        return { img: makeImage(sp.buf, sp.w, sp.h, true), w: sp.w, h: sp.h, key: key, id: id };
    }

    // ---------------------------------------------------------------- sprite raster queue (one per slice)
    function queueSprite(id, key, prio) {
        for (var i = 0; i < work.length; i++) if (work[i].id === id) { work[i].key = key; work[i].prio = Math.max(work[i].prio, prio); return; }
        work.push({ id: id, key: key, prio: prio });
        if (!pumping) { pumping = true; Qt.callLater(pump); }
    }
    function pump() {
        pumping = false;
        var M = curM;
        if (!work.length || !M || !animations) { work = []; return; }
        var pick = 0;
        for (var i = 1; i < work.length; i++) if (work[i].prio > work[pick].prio) pick = i;
        var w = work.splice(pick, 1)[0], s = idToSlot[w.id];
        if (s !== undefined && cloudRep.itemAt(s).key !== w.key) {
            try { setRaster(cloudRep.itemAt(s), spriteImage(M, w.id, w.key)); }
            catch (e) { console.warn("BitDay: sprite failed:", e); }
        }
        if (work.length) { pumping = true; Qt.callLater(pump); }
    }
    function setRaster(cs, r) {
        if (!r || r.id !== cs.cid) return;
        // grow-only canvas buckets: no resize (and no blank frame) for the common case
        var bw = Math.max(cs.width, Math.ceil(r.w / 32) * 32), bh = Math.max(cs.height, Math.ceil(r.h / 16) * 16);
        if (bw !== cs.width || bh !== cs.height) { cs.width = bw; cs.height = bh; }
        cs.pend = r;
        cs.requestPaint();
    }
    function paintSpriteCanvas(cs) {
        var p = cs.pend;
        if (!p) return;
        cs.pend = null;
        if (p.id !== cs.cid) return;                     // the slot changed hands meanwhile
        var ctx = cs.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, cs.width, cs.height);
        if (p.img) ctx.drawImage(p.img, 0, 0);
        var wasEmpty = cs.key === "";
        cs.key = p.key;
        if (wasEmpty) showSlot(cs, true);                // first raster: shown now (same frame)
    }

    // ---------------------------------------------------------------- animation
    Timer {
        id: animTimer
        interval: root.animInterval
        repeat: true
        running: root.animRunning
        onTriggered: root.tick()
    }

    function tick() {
        var M = curM;
        if (!M || !animations || !sceneState) return;
        var now = Date.now();
        var D = Scene.pixDrift(M, now);
        if (D !== lastD) applyClouds(M, { drift: D, clouds: Scene.cloudList(M, D), deck: Scene.deckState(M, D) }, null, false);
        var light = Scene.frameLight(M, now);
        applyTrees(M, light);
        applyAurora(M, light);
        applyMeteors(M, light);
        applyParticles(M, light);
        schedule(M, now);
    }

    // timer cadence: the next whole-pixel cloud step, 15 fps for falling precipitation and strong-wind particles, 10 fps
    // for the slow ones (petals / seeds / leaves in a breeze), trees, aurora and meteors in flight; stopped when nothing
    // moves
    function schedule(M, now) {
        var an = M.animated, iv = 1e9;
        if (an.clouds) iv = Scene.nextCloudStep(M, now);
        if (an.particles) iv = Math.min(iv, (softwareSG || !(M.wx.precip > 0.02 || M.wx.wind >= 0.5)) ? 100 : 66);
        if (an.trees || an.aurora) iv = Math.min(iv, 100);
        if (an.meteors && M.meteors) {
            var t = now / 1000, ns = Events.nextMeteorStart(M.meteors, t);
            if (ns !== null) iv = Math.min(iv, ns <= t ? 66 : Math.max(66, (ns - t) * 1000));
        }
        if (iv >= 1e9) { needAnim = false; return; }
        animInterval = Math.max(33, Math.min(60000, Math.round(iv)));
        needAnim = true;
    }

    function hideAnimated() {
        for (var i = 0; i < cloudRep.count; i++) freeSlot(i);
        idToSlot = {}; ghosts = {}; work = []; lastD = null; lastClouds = [];
        for (i = 0; i < 2; i++) deckPair(i).reset();
        deckCur = -1;
        root.treeCount = 0;
        root.auroraCount = 0;
        meteorCanvas.rects = []; meteorCanvas.requestPaint();
        particleCanvas.rects = []; particleCanvas.flash = 0; particleCanvas.requestPaint();
        boltCanvas.rects = []; boltCanvas.requestPaint();
    }

    // ---- cloud sprites: slots keyed by sprite id; a slot keeps its raster until a new one is painted
    // F = {drift, clouds, deck}; imgs = rasters prepared for this minute (id -> spriteImage) or null
    function applyClouds(M, F, imgs, first) {
        var seen = {}, map = idToSlot, i, s, c, cs, W = M.W, prevD = lastD;
        lastD = F.drift;
        lastClouds = F.clouds;
        for (i = 0; i < F.clouds.length; i++) seen[F.clouds[i].id] = F.clouds[i];
        // clouds that left the list: gone over a screen edge -> freed; still inside (faded out by the sky level) -> a
        // ghost that keeps drifting with its family while its opacity eases to 0
        for (var id in map) {
            if (seen[id]) continue;
            s = map[id]; cs = cloudRep.itemAt(s);
            delete map[id];
            var inside = cs.visible && cs.key !== "" && cs.x + cs.rw > 0 && cs.x < W;
            if (!first && inside && cs.opacity > 0.01) {
                // cs.x was placed at the previous drift (prevD; null right after a new minute: the minute's own drift)
                ghosts[s] = { x0: cs.x, D0: prevD === null ? F.drift : prevD, f: Clouds.FAM_SPEED[cs.family] || 1,
                              until: Date.now() + Scene.OPACITY_EASE * 1000 + 300 };
                cs.cid = "#ghost"; cs.opacity = 0;          // Behavior: eased to 0
            } else freeSlot(s);
        }
        var gnow = Date.now();
        for (var g in ghosts) {
            var gh = ghosts[g], gs = cloudRep.itemAt(+g);
            if (gnow > gh.until) { delete ghosts[g]; freeSlot(+g); continue; }
            gs.x = gh.x0 + Math.round(gh.f * (F.drift - gh.D0));
        }
        for (i = 0; i < F.clouds.length; i++) {
            c = F.clouds[i];
            s = map[c.id];
            var fresh = s === undefined;
            if (fresh) {
                s = allocSlot();
                if (s < 0) continue;
                map[c.id] = s;
                cs = cloudRep.itemAt(s);
                cs.cid = c.id; cs.key = ""; cs.pend = null; cs.visible = false; cs.family = c.family;
                // a cloud appearing inside the screen (weather change) fades in; one sliding in over an edge is shown as it is
                cs.fadeIn = !first && c.x > 0 && c.x + c.w < W;
            }
            cs = cloudRep.itemAt(s);
            cs.x = c.x; cs.y = c.y; cs.z = c.z; cs.rw = c.w; cs.rh = c.h; cs.target = c.opacity;
            if (cs.key === "") { if (cs.visible) cs.visible = false; }
            else showSlot(cs, false);
            if (cs.key !== c.key) {
                var r = imgs ? imgs[c.id] : null;
                if (r) setRaster(cs, r);
                else queueSprite(c.id, c.key, cs.key === "" ? 2 : 1);
            }
        }
        // drop queued rasters of clouds that are gone
        for (i = work.length - 1; i >= 0; i--) if (!seen[work[i].id]) work.splice(i, 1);
        applyDeck(F.deck);
    }
    function showSlot(cs, firstRaster) {
        if (firstRaster && cs.fadeIn) { cs.ease = false; cs.opacity = 0; cs.ease = true; cs.opacity = cs.target; }
        else if (firstRaster || !cs.visible) { cs.ease = false; cs.opacity = cs.target; cs.ease = true; }
        else if (cs.opacity !== cs.target) cs.opacity = cs.target;
        cs.visible = cs.target > 0.003;
    }
    function allocSlot() {
        var used = {};
        for (var id in idToSlot) used[idToSlot[id]] = true;
        for (var g in ghosts) used[g] = true;
        for (var i = 0; i < cloudRep.count; i++) if (!used[i]) return i;
        // no slot left: recycle the oldest ghost
        for (g in ghosts) { delete ghosts[g]; freeSlot(+g); return +g; }
        return -1;
    }
    function freeSlot(i) {
        var cs = cloudRep.itemAt(i);
        cs.visible = false; cs.cid = ""; cs.key = ""; cs.pend = null; cs.ease = false; cs.opacity = 0;
    }

    // ---- nimbostratus deck: two tile pairs; a new raster goes into the other pair, which fades in over the old one
    function deckPair(k) { return deckRep.itemAt(k); }
    function flipDeck(M, d, first) {
        if (!d) return;
        var k = deckCur === 0 ? 1 : 0, dp = deckPair(k), old = deckCur >= 0 ? deckPair(deckCur) : null;
        // a cross-fade still running when the next raster arrives: the newer pair becomes the full base first
        if (old && old.visible && !old.fadingOut && old.pending === 0) old.settle();
        dp.load(d, first || !old || !old.visible);
        deckCur = k;
    }
    function applyDeck(ds) {
        var cur = deckCur >= 0 ? deckPair(deckCur) : null;
        if (!ds) {                                        // no deck (sky ≤ 3): fade the shown one out
            for (var i = 0; i < 2; i++) deckPair(i).fadeOut();
            return;
        }
        for (i = 0; i < 2; i++) { var p = deckPair(i); if (p.visible || p.pending > 0) p.x = ds.x; }
        if (cur && cur.key === ds.key) cur.target = ds.opacity;
    }

    // ---- trees, aurora, meteors, particles
    function applyTrees(M, L) {
        for (var i = 0; i < M.trees.length; i++) {
            var it = treeRep.itemAt(i);
            if (!it) continue;
            var f = Math.max(0, Math.min(it.nf - 1, L.trees[i] | 0));
            if (it.frame !== f) it.frame = f;
        }
    }
    function applyAurora(M, L) {
        for (var i = 0; i < L.aurora.length && i < auroraRep.count; i++) {
            var ac = auroraRep.itemAt(i);
            ac.x = L.aurora[i].x;
            ac.opacity = Math.round(L.aurora[i].opacity * 64) / 64;
        }
    }
    function applyMeteors(M, L) {
        var r = L.meteors || [];
        if (r.length || meteorCanvas.rects.length) { meteorCanvas.rects = r; meteorCanvas.requestPaint(); }
    }
    function applyParticles(M, L) {
        var P = L.particles, rects = P ? P.rects : [], flash = P ? P.flash : 0, bolt = P && P.bolt ? P.bolt : [];
        if (rects.length || flash > 0 || particleCanvas.rects.length || particleCanvas.flash > 0) {
            particleCanvas.rects = rects; particleCanvas.flash = flash; particleCanvas.requestPaint();
        }
        if (bolt.length || boltCanvas.rects.length) { boltCanvas.rects = bolt; boltCanvas.requestPaint(); }
    }
    function drawRects(ctx, rects) {
        var last = "";
        for (var i = 0; i < rects.length; i++) {
            var q = rects[i];
            if (!(q.a > 0)) continue;
            var st = "rgba(" + (q.r | 0) + "," + (q.g | 0) + "," + (q.b | 0) + "," + (q.a >= 1 ? 1 : q.a.toFixed(3)) + ")";
            if (st !== last) { ctx.fillStyle = st; last = st; }   // the colour string is parsed by Qt on every assignment
            ctx.fillRect(q.x, q.y, q.w, q.h);
        }
    }


    Rectangle { anchors.fill: parent; color: "#1b1340" }

    // ---------------------------------------------------------------- the scene (low-res, nearest upscale)
    property int treeCount: 0
    property int auroraCount: 0

    // creates ImageData objects (blankImage); never shown and never painted: its readback outside 1 × 1 is transparent
    Canvas { id: factory; width: 1; height: 1; opacity: 0; renderTarget: Canvas.Image }

    Item {
        id: stage
        readonly property real k: root.pscale / root.dpr
        width: root.iw * k
        height: root.ih * k
        // centred on whole device pixels
        x: Math.floor((root.width - width) / 2 * root.dpr) / root.dpr
        y: Math.floor((root.height - height) / 2 * root.dpr) / root.dpr
        clip: true

        Item {
            id: world
            width: root.iw; height: root.ih
            // internal pixels scaled by pscale / dpr: every item sits at whole internal pixels and every canvas is drawn with
            // nearest sampling. At an integer DPR that alone gives exact pscale × pscale art pixels, so no layer (an extra
            // full-window render pass on every animation frame: ~15 % of the CPU). At a fractional DPR the
            // canvases' backing stores are scaled by the DPR and resampled: the stack is then rendered at internal resolution
            // into a layer and upscaled with nearest.
            readonly property bool fractionalDpr: root.dpr !== Math.floor(root.dpr)
            layer.enabled: fractionalDpr; layer.smooth: false; layer.textureSize: Qt.size(root.iw, root.ih)
            scale: stage.k
            transformOrigin: Item.TopLeft

            // 1 background: sky, stars, moon, sun, glows, rainbow, sea, terrain, ground vegetation (per minute)
            //   (animations off: the full composite)
            Canvas {
                id: bgCanvas
                z: 1
                width: root.iw; height: root.ih
                canvasSize: Qt.size(root.iw, root.ih)
                smooth: false; antialiasing: false
                renderTarget: Canvas.Image
                property var img: null
                onPaint: {
                    var ctx = getContext("2d");
                    if (img) ctx.drawImage(img, 0, 0);
                }
            }

            // 2..6.5 sky layers, clipped at the horizon
            Item {
                id: sky
                z: 2
                width: root.iw; height: root.horizonY
                clip: true
                visible: root.animations

                // 2 aurora curtains (painted per minute, x drift + opacity shimmer)
                Repeater {
                    id: auroraRep
                    model: 4
                    delegate: Canvas {
                        z: 2
                        visible: index < root.auroraCount && img !== null
                        width: 1; height: 1
                        canvasSize: Qt.size(width, height)
                        smooth: false; antialiasing: false
                        renderTarget: Canvas.Image
                        property var img: null
                        onPaint: {
                            var ctx = getContext("2d");
                            ctx.clearRect(0, 0, width, height);
                            if (img) ctx.drawImage(img, 0, 0);
                        }
                    }
                }

                // 3 meteors (only while one is in flight; hidden when empty: no full-sky blend per frame)
                Canvas {
                    id: meteorCanvas
                    z: 3
                    visible: rects.length > 0
                    width: root.cdim(root.iw) / root.cdpr; height: root.cdim(root.horizonY) / root.cdpr
                    scale: root.cdpr; transformOrigin: Item.TopLeft
                    canvasSize: Qt.size(width, height)
                    smooth: false; antialiasing: false
                    renderTarget: Canvas.Image
                    property var rects: []
                    onPaint: {
                        var ctx = getContext("2d");
                        ctx.setTransform(1 / root.cdpr, 0, 0, 1 / root.cdpr, 0, 0);
                        ctx.clearRect(0, 0, width * root.cdpr, height * root.cdpr);
                        root.drawRects(ctx, rects);
                    }
                }

                // 4 clouds: cirrus (z 1) < nimbostratus deck (z 2) < cumulus (z 3.x) < cumulonimbus (z 4.x)
                Item {
                    id: cloudLayer
                    z: Scene.CLOUD_Z
                    width: root.iw; height: root.horizonY

                    // the deck: a pair of tiles (x, x + w) moved by x; two pairs for the cross-fade of a new raster
                    Repeater {
                        id: deckRep
                        model: 2
                        delegate: Item {
                            id: dp
                            z: 2
                            visible: false
                            height: root.horizonY
                            property string key: ""
                            property int w: 0
                            property int pending: 0                 // tiles still to paint
                            property var img: null
                            property real target: 1
                            property bool fadingOut: false
                            property bool immediate: false
                            opacity: 0
                            function other() { return root.deckPair(index === 0 ? 1 : 0); }
                            function reset() { fade.stop(); visible = false; key = ""; img = null; pending = 0; opacity = 0; fadingOut = false; }
                            // ends a cross-fade still running (stop() does not emit finished): the pair shows its target now
                            function settle() { fade.stop(); opacity = target; }
                            // d = {img, key, w, h}; now = show without the cross-fade (first minute)
                            function load(d, now) {
                                fade.stop(); fadingOut = false;
                                key = d.key; w = d.w; img = d.img; target = 1; immediate = now;
                                tA.width = d.w; tA.height = d.h; tB.width = d.w; tB.height = d.h; tB.x = d.w;
                                pending = 2; tA.requestPaint(); tB.requestPaint();
                            }
                            function painted() {
                                if (--pending > 0) return;
                                var o = other();
                                z = 2.01; o.z = 2;
                                if (root.curM && root.curM.deck) {
                                    x = Scene.deckState(root.curM, root.lastD === null ? Scene.pixDrift(root.curM, Date.now()) : root.lastD).x;
                                    target = root.curM.deck.opacity;
                                }
                                visible = true;
                                if (immediate) { opacity = target; o.reset(); return; }
                                fade.from = 0; fade.to = target; fade.start();
                            }
                            function fadeOut() {
                                if (!visible || fadingOut || pending > 0) return;
                                fadingOut = true; fade.stop(); fade.from = opacity; fade.to = 0; fade.start();
                            }
                            onTargetChanged: if (visible && !fade.running && !fadingOut) opacity = target
                            NumberAnimation {
                                id: fade
                                target: dp; property: "opacity"; duration: Scene.OPACITY_EASE * 1000
                                onFinished: {
                                    if (dp.fadingOut) { dp.reset(); return; }
                                    // only the pair holding the newest raster may retire the other one
                                    var o = dp.other();
                                    if (root.deckPair(root.deckCur) === dp && o.pending === 0) o.reset();
                                }
                            }
                            Canvas {
                                id: tA
                                width: 1; height: 1
                                canvasSize: Qt.size(width, height)
                                smooth: false; antialiasing: false
                                renderTarget: Canvas.Image
                                onPaint: { var ctx = getContext("2d"); ctx.clearRect(0, 0, width, height); if (dp.img) ctx.drawImage(dp.img, 0, 0); dp.painted(); }
                            }
                            Canvas {
                                id: tB
                                width: 1; height: 1
                                canvasSize: Qt.size(width, height)
                                smooth: false; antialiasing: false
                                renderTarget: Canvas.Image
                                onPaint: { var ctx = getContext("2d"); ctx.clearRect(0, 0, width, height); if (dp.img) ctx.drawImage(dp.img, 0, 0); dp.painted(); }
                            }
                        }
                    }

                    // cloud sprites (≤ 8 cirrus + 24 cumulus + 4 cumulonimbus listed, + fading ghosts)
                    Repeater {
                        id: cloudRep
                        model: 44
                        delegate: Canvas {
                            id: cs
                            visible: false
                            width: 32; height: 16
                            canvasSize: Qt.size(width, height)
                            smooth: false; antialiasing: false
                            renderTarget: Canvas.Image
                            property string cid: ""
                            property string key: ""               // raster painted in the canvas
                            property string family: ""
                            property int rw: 0
                            property int rh: 0
                            property real target: 1               // opacity from Scene (eased by the Behavior)
                            property bool fadeIn: false
                            property bool ease: false
                            property var pend: null
                            opacity: 0
                            Behavior on opacity { enabled: cs.ease; NumberAnimation { duration: Scene.OPACITY_EASE * 1000 } }
                            onPaint: root.paintSpriteCanvas(cs)
                        }
                    }
                }

                // 5 rainbow (per minute), in front of the clouds
                Canvas {
                    id: bowCanvas
                    z: 5
                    visible: img !== null
                    width: root.iw; height: root.horizonY
                    canvasSize: Qt.size(width, height)
                    smooth: false; antialiasing: false
                    renderTarget: Canvas.Image
                    property var img: null
                    onPaint: {
                        var ctx = getContext("2d");
                        ctx.clearRect(0, 0, width, height);
                        if (img) ctx.drawImage(img, 0, 0);
                    }
                }

                // 6.5 lightning bolt (under the trees and the fog; hidden when empty)
                Canvas {
                    id: boltCanvas
                    z: 6.5
                    visible: rects.length > 0
                    width: root.cdim(root.iw) / root.cdpr; height: root.cdim(root.horizonY) / root.cdpr
                    scale: root.cdpr; transformOrigin: Item.TopLeft
                    canvasSize: Qt.size(width, height)
                    smooth: false; antialiasing: false
                    renderTarget: Canvas.Image
                    property var rects: []
                    onPaint: {
                        var ctx = getContext("2d");
                        ctx.setTransform(1 / root.cdpr, 0, 0, 1 / root.cdpr, 0, 0);
                        ctx.clearRect(0, 0, width * root.cdpr, height * root.cdpr);
                        root.drawRects(ctx, rects);
                    }
                }
            }

            // 7 trees: all sway frames stacked in one canvas, the shown frame chosen by the offset (back to front)
            Item {
                id: treeLayer
                z: 7
                width: root.iw; height: root.ih
                visible: root.animations
                Repeater {
                    id: treeRep
                    model: root.treeCount
                    delegate: Item {
                        id: tItem
                        clip: true
                        property int fh: 1
                        property int nf: 1
                        property int frame: 0
                        property alias cv: tCv
                        Canvas {
                            id: tCv
                            y: -tItem.frame * tItem.fh
                            width: tItem.width; height: tItem.fh * tItem.nf
                            canvasSize: Qt.size(width, height)
                            smooth: false; antialiasing: false
                            renderTarget: Canvas.Image
                            property var img: null
                            onPaint: {
                                var ctx = getContext("2d");
                                ctx.clearRect(0, 0, width, height);
                                if (img) ctx.drawImage(img, 0, 0);
                            }
                        }
                    }
                }
            }

            // 8 fog (per minute)
            Canvas {
                id: fogCanvas
                z: 8
                visible: root.animations && img !== null
                width: root.iw; height: root.ih
                canvasSize: Qt.size(root.iw, root.ih)
                smooth: false; antialiasing: false
                renderTarget: Canvas.Image
                property var img: null
                onPaint: {
                    var ctx = getContext("2d");
                    ctx.clearRect(0, 0, width, height);
                    if (img) ctx.drawImage(img, 0, 0);
                }
            }

            // 9 particles: rain / snow / hail / petals / leaves / seeds / powder / glints + lightning flash
            Canvas {
                id: particleCanvas
                z: 9
                visible: root.animations && (rects.length > 0 || flash > 0)
                width: root.cdim(root.iw) / root.cdpr; height: root.cdim(root.ih) / root.cdpr
                scale: root.cdpr; transformOrigin: Item.TopLeft
                canvasSize: Qt.size(width, height)
                smooth: false; antialiasing: false
                renderTarget: Canvas.Image
                property var rects: []
                property real flash: 0
                onPaint: {
                    var ctx = getContext("2d");
                    ctx.setTransform(1 / root.cdpr, 0, 0, 1 / root.cdpr, 0, 0);
                    ctx.clearRect(0, 0, width * root.cdpr, height * root.cdpr);
                    root.drawRects(ctx, rects);
                    if (flash > 0) {
                        ctx.fillStyle = "rgba(255,255,255," + Math.min(1, flash).toFixed(3) + ")";
                        ctx.fillRect(0, 0, width * root.cdpr, height * root.cdpr);
                    }
                }
            }
        }
    }
}

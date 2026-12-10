/*
    BitDay dynamic wallpaper - settings page (Plasma 6).

    Every key of contents/config/main.xml has a matching cfg_<Key> property (and a
    cfg_<Key>Default one). Controls are initialised from the cfg_ values and write back only
    from user-driven signals (onToggled, onValueModified, onActivated, onTextEdited), so there
    is no binding loop and no spurious "changed" state when the page opens.
*/

import QtQuick
import QtQuick.Controls as QQC2
import QtQuick.Layouts
import org.kde.kirigami as Kirigami

import "../code/weather.js" as Weather

Item {
    id: root

    // The page scrolls by itself (vertical bar): a small implicit height lets the dialog give it the
    // available height, and the form scrolls inside.
    implicitHeight: Kirigami.Units.gridUnit * 20
    implicitWidth: form.implicitWidth
    property alias formLayout: form

    // Set by the configuration dialog.
    property var configDialog

    // The dialog's map of the wallpaper settings. While BitDay is the active wallpaper this is the
    // very map the wallpaper writes its automatic-location cache to, so it is always up to date.
    readonly property var liveConfig: (configDialog && configDialog.wallpaperConfiguration)
        ? configDialog.wallpaperConfiguration : null
    readonly property bool liveHasCache: (liveConfig && liveConfig.HasCachedLocation !== undefined)
        ? !!liveConfig.HasCachedLocation : cfg_HasCachedLocation
    readonly property real liveCachedLatitude: (liveConfig && liveConfig.CachedLatitude !== undefined)
        ? Number(liveConfig.CachedLatitude) : cfg_CachedLatitude
    readonly property real liveCachedLongitude: (liveConfig && liveConfig.CachedLongitude !== undefined)
        ? Number(liveConfig.CachedLongitude) : cfg_CachedLongitude
    readonly property string liveCachedName: (liveConfig && liveConfig.CachedLocationName !== undefined)
        ? String(liveConfig.CachedLocationName) : cfg_CachedLocationName

    // Called by the dialog (ConfigurationContainmentAppearance.saveConfig) right before it copies
    // every cfg_ value back into the settings. Refresh the cache keys first, so that a location
    // detected by the wallpaper while this page was open is not overwritten by the old one.
    function saveConfig() {
        if (root.cfg_HasCachedLocation !== root.liveHasCache) {
            root.cfg_HasCachedLocation = root.liveHasCache;
        }
        if (root.cfg_CachedLatitude !== root.liveCachedLatitude) {
            root.cfg_CachedLatitude = root.liveCachedLatitude;
        }
        if (root.cfg_CachedLongitude !== root.liveCachedLongitude) {
            root.cfg_CachedLongitude = root.liveCachedLongitude;
        }
        if (root.cfg_CachedLocationName !== root.liveCachedName) {
            root.cfg_CachedLocationName = root.liveCachedName;
        }
    }

    // ---- Settings (contents/config/main.xml, group General) --------------------------------
    property int cfg_LocationMode: 0
    property real cfg_Latitude: 0
    property real cfg_Longitude: 0
    property string cfg_LocationName: ""
    // Cache written by the wallpaper itself: declared so the dialog does not warn, never edited here.
    property real cfg_CachedLatitude: 0
    property real cfg_CachedLongitude: 0
    property string cfg_CachedLocationName: ""
    property bool cfg_HasCachedLocation: false
    property bool cfg_WeatherEnabled: true
    property int cfg_WeatherMode: 0
    property int cfg_ManualSkyLevel: 1
    property int cfg_ManualPrecipLevel: 0
    property string cfg_ManualPrecipType: "rain"
    property int cfg_ManualWindLevel: 1
    property string cfg_ManualWindFrom: "west"
    property int cfg_ManualFogLevel: 0
    property int cfg_ManualStormLevel: 0
    property bool cfg_ForceTimeEnabled: false
    property int cfg_ForceTime: 720
    property string cfg_ForceSeason: ""
    property bool cfg_ForceAurora: false
    property bool cfg_ForceMeteors: false
    property bool cfg_ShowVegetation: true
    property bool cfg_Animations: true

    property int cfg_LocationModeDefault: 0
    property real cfg_LatitudeDefault: 0
    property real cfg_LongitudeDefault: 0
    property string cfg_LocationNameDefault: ""
    property real cfg_CachedLatitudeDefault: 0
    property real cfg_CachedLongitudeDefault: 0
    property string cfg_CachedLocationNameDefault: ""
    property bool cfg_HasCachedLocationDefault: false
    property bool cfg_WeatherEnabledDefault: true
    property int cfg_WeatherModeDefault: 0
    property int cfg_ManualSkyLevelDefault: 1
    property int cfg_ManualPrecipLevelDefault: 0
    property string cfg_ManualPrecipTypeDefault: "rain"
    property int cfg_ManualWindLevelDefault: 1
    property string cfg_ManualWindFromDefault: "west"
    property int cfg_ManualFogLevelDefault: 0
    property int cfg_ManualStormLevelDefault: 0
    property bool cfg_ForceTimeEnabledDefault: false
    property int cfg_ForceTimeDefault: 720
    property string cfg_ForceSeasonDefault: ""
    property bool cfg_ForceAuroraDefault: false
    property bool cfg_ForceMeteorsDefault: false
    property bool cfg_ShowVegetationDefault: true
    property bool cfg_AnimationsDefault: true

    // ---- Choice lists ----------------------------------------------------------------------
    // what each step of the "Ciel" slider draws; the sky decides the highest precipitation and storm
    readonly property var skyDescriptions: [
        "Aucun nuage, pas de précipitations.",
        "Quelques cirrus, pas de précipitations.",
        "Quelques cumulus blancs. Précipitations : faibles au plus. Arc-en-ciel possible.",
        "Nombreux cumulus gris. Précipitations : moyennes au plus. Grêle et orage lointain possibles.",
        "Ciel gris couvert. Toutes les précipitations, jusqu'à la drache, et l'orage proche possibles."
    ]
    readonly property var precipTypeChoices: [
        { value: "rain", text: "Pluie" },
        { value: "snow", text: "Neige" },
        { value: "hail", text: "Grêle" }
    ]
    readonly property var windFromChoices: [
        { value: "west", text: "de l'ouest" },
        { value: "east", text: "de l'est" }
    ]
    readonly property var seasonChoices: [
        { value: "", text: "Automatique (selon la date)" },
        { value: "spring", text: "Printemps" },
        { value: "summer", text: "Été" },
        { value: "autumn", text: "Automne" },
        { value: "winter", text: "Hiver" }
    ]

    // ---- City search state -----------------------------------------------------------------
    property var searchResults: []      // [{name, admin1, country, lat, lon}]
    property var searchResultTexts: []  // [{text}] for the ComboBox
    property string searchStatus: ""
    property bool searching: false
    property int searchSeq: 0
    property var searchHandle: null

    // ---- Helpers ---------------------------------------------------------------------------
    function indexIn(choices, value) {
        for (var i = 0; i < choices.length; i++) {
            if (choices[i].value === value) {
                return i;
            }
        }
        return 0;
    }

    // ---- Manual weather --------------------------------------------------------------------
    readonly property int maxPrecip: Weather.maxPrecipStep(cfg_ManualSkyLevel)
    readonly property int maxStorm: Weather.maxStormStep(cfg_ManualSkyLevel)

    // The sky decides: lowering it lowers the precipitation and the storm with it.
    function setSkyLevel(level) {
        var l = Math.max(1, Math.min(5, Math.round(level)));
        if (root.cfg_ManualSkyLevel !== l) {
            root.cfg_ManualSkyLevel = l;
        }
        var mp = Weather.maxPrecipStep(l), ms = Weather.maxStormStep(l);
        if (root.cfg_ManualPrecipLevel > mp) {
            root.cfg_ManualPrecipLevel = mp;
        }
        if (root.cfg_ManualStormLevel > ms) {
            root.cfg_ManualStormLevel = ms;
        }
    }

    readonly property string precipHint: {
        if (root.maxPrecip === 0) {
            return "Pas de précipitations par ce ciel : il faut au moins « Nuageux ».";
        }
        if (root.cfg_ManualPrecipType === "hail" && root.cfg_ManualSkyLevel < 4 && root.cfg_ManualPrecipLevel > 0) {
            return "Grêle : il faut un ciel très nuageux ou couvert (elle tombe ici en pluie).";
        }
        if (root.maxPrecip < 4) {
            return "Au plus « " + Weather.PRECIP_NAMES[root.maxPrecip] + " » par ce ciel.";
        }
        return "";
    }
    readonly property string stormHint: root.maxStorm === 0
        ? "Pas d'orage par ce ciel : il faut « Très nuageux » (orage lointain) ou « Couvert »."
        : (root.maxStorm === 1 ? "Au plus un orage lointain par ce ciel ; « Couvert » permet l'orage proche." : "")

    // Hemisphere of the place the wallpaper uses (unknown → north): the landscape faces the equator.
    readonly property bool facingSouth: {
        if (root.cfg_LocationMode === 1) {
            return !(root.cfg_Latitude < 0);
        }
        return !(root.liveHasCache && root.liveCachedLatitude < 0);
    }

    // where the clouds go on screen for a wind from the east (FROM 90°) or the west (FROM 270°)
    function windHint(from) {
        var s = Weather.windScreen(from === "east" ? 90 : 270, root.facingSouth);
        return "→ les nuages partent vers la " + (s.lateral > 0 ? "droite" : "gauche")
            + (root.facingSouth ? "." : " (hémisphère sud : le paysage regarde vers le nord).");
    }

    function formatCoord(v) {
        var n = Number(v);
        return isFinite(n) ? n.toFixed(4) : "0.0000";
    }

    // Accepts "48.8566" or "48,8566" (French decimal comma). Returns null when invalid.
    function parseCoord(s, maxAbs) {
        var t = String(s).trim().replace(",", ".");
        if (!/^-?\d+(\.\d*)?$/.test(t)) {
            return null;
        }
        var v = parseFloat(t);
        if (!isFinite(v) || Math.abs(v) > maxAbs) {
            return null;
        }
        return v;
    }

    function pad2(n) {
        return (n < 10 ? "0" : "") + n;
    }

    function resultText(r) {
        var parts = [];
        var fields = [r.name, r.admin1, r.country];
        for (var i = 0; i < fields.length; i++) {
            var f = fields[i] ? String(fields[i]) : "";
            if (f !== "" && parts.indexOf(f) < 0) {
                parts.push(f);
            }
        }
        return parts.join(", ") + " (" + Number(r.lat).toFixed(2) + ", " + Number(r.lon).toFixed(2) + ")";
    }

    function cancelSearch() {
        if (searchTimer) {
            searchTimer.stop();
        }
        root.searchSeq += 1;            // any late callback is now ignored
        var h = root.searchHandle;
        root.searchHandle = null;
        root.searching = false;
        if (h && typeof h.abort === "function") {
            try {
                h.abort();
            } catch (e) {
                // ignore
            }
        }
    }

    function startSearch() {
        var q = cityField.text.trim();
        cancelSearch();
        if (q === "") {
            root.searchStatus = "Saisissez le nom d'une ville.";
            return;
        }
        root.searchSeq += 1;
        var seq = root.searchSeq;
        root.searching = true;
        root.searchStatus = "Recherche…";
        searchTimer.restart();
        var h = null;
        try {
            h = Weather.geocode(q, "fr", function (err, list) {
                if (seq !== root.searchSeq) {
                    return;
                }
                root.finishSearch(err, list);
            });
        } catch (e) {
            if (seq === root.searchSeq) {
                root.finishSearch(String(e), null);
            }
            return;
        }
        // The callback may already have run synchronously.
        if (seq === root.searchSeq && root.searching) {
            root.searchHandle = h;
        }
    }

    function finishSearch(err, list) {
        searchTimer.stop();
        root.searching = false;
        root.searchHandle = null;
        if (err) {
            root.searchResults = [];
            root.searchResultTexts = [];
            root.searchStatus = "Erreur réseau : " + err;
            return;
        }
        if (!list || list.length === 0) {
            root.searchResults = [];
            root.searchResultTexts = [];
            root.searchStatus = "Aucun résultat.";
            return;
        }
        var texts = [];
        for (var i = 0; i < list.length; i++) {
            texts.push({ text: resultText(list[i]) });
        }
        root.searchResults = list;
        root.searchResultTexts = texts;
        root.searchStatus = list.length === 1 ? "1 résultat." : list.length + " résultats : choisissez le bon lieu ci-dessus.";
        resultsCombo.currentIndex = 0;
        applyResult(0);
    }

    function applyResult(i) {
        var r = root.searchResults[i];
        if (!r) {
            return;
        }
        var lat = Number(r.lat);
        var lon = Number(r.lon);
        if (!isFinite(lat) || !isFinite(lon)) {
            return;
        }
        root.cfg_Latitude = Math.round(lat * 10000) / 10000;
        root.cfg_Longitude = Math.round(lon * 10000) / 10000;
        root.cfg_LocationName = r.country ? (r.name + ", " + r.country) : String(r.name || "");
        // Text fields without focus are refreshed by the onCfg_...Changed handlers; force it here too.
        latField.text = formatCoord(root.cfg_Latitude);
        lonField.text = formatCoord(root.cfg_Longitude);
        nameField.text = root.cfg_LocationName;
    }

    // A slider moved by hand loses its value binding (Qt Quick Controls). Every step slider re-binds its value to its
    // setting after each move (rebind), and when the sky lowers the precipitation or the storm the handles are re-bound
    // here too, after the current event (callLater), so the handle always shows the stored step.
    function rebind(slider, getter) {
        slider.value = Qt.binding(getter);
    }
    function rebindAll() {
        rebind(skySlider, function () { return root.cfg_ManualSkyLevel; });
        rebind(precipSlider, function () { return root.cfg_ManualPrecipLevel; });
        rebind(windSlider, function () { return root.cfg_ManualWindLevel; });
        rebind(fogSlider, function () { return root.cfg_ManualFogLevel; });
        rebind(stormSlider, function () { return root.cfg_ManualStormLevel; });
    }
    function rebindNow() {
        rebindAll();
        Qt.callLater(rebindAll);
    }
    onCfg_ManualPrecipLevelChanged: rebindNow()
    onCfg_ManualStormLevelChanged: rebindNow()
    onCfg_ManualSkyLevelChanged: rebindNow()

    onCfg_LatitudeChanged: {
        if (latField && !latField.activeFocus) {
            latField.text = formatCoord(cfg_Latitude);
        }
    }
    onCfg_LongitudeChanged: {
        if (lonField && !lonField.activeFocus) {
            lonField.text = formatCoord(cfg_Longitude);
        }
    }
    onCfg_LocationNameChanged: {
        if (nameField && !nameField.activeFocus) {
            nameField.text = cfg_LocationName;
        }
    }

    Component.onCompleted: {
        latField.text = formatCoord(cfg_Latitude);
        lonField.text = formatCoord(cfg_Longitude);
        nameField.text = cfg_LocationName;
    }

    Component.onDestruction: {
        cancelSearch();
    }

    Timer {
        id: searchTimer
        interval: 15000
        repeat: false
        onTriggered: {
            if (root.searching) {
                root.cancelSearch();
                root.searchStatus = "Délai dépassé : le serveur ne répond pas.";
            }
        }
    }

    QQC2.ButtonGroup {
        id: locationGroup
    }

    QQC2.ButtonGroup {
        id: weatherGroup
    }

    QQC2.ScrollView {
        id: scroll
        anchors.fill: parent
        contentWidth: availableWidth
        contentHeight: form.implicitHeight
        QQC2.ScrollBar.vertical.policy: QQC2.ScrollBar.AlwaysOn
        QQC2.ScrollBar.horizontal.policy: QQC2.ScrollBar.AlwaysOff

    Kirigami.FormLayout {
        id: form
        width: scroll.availableWidth
        twinFormLayouts: (typeof parentLayout !== "undefined" && parentLayout) ? parentLayout : []

    // =========================================================================================
    // Position
    // =========================================================================================
    Kirigami.Separator {
        Kirigami.FormData.isSection: true
        Kirigami.FormData.label: "Position"
    }

    QQC2.RadioButton {
        id: autoRadio
        Kirigami.FormData.label: "Mode :"
        text: "Automatique (adresse IP)"
        checked: root.cfg_LocationMode === 0
        QQC2.ButtonGroup.group: locationGroup
        onToggled: {
            if (checked) {
                root.cfg_LocationMode = 0;
            }
        }
    }

    QQC2.RadioButton {
        id: manualRadio
        text: "Manuelle"
        checked: root.cfg_LocationMode === 1
        QQC2.ButtonGroup.group: locationGroup
        onToggled: {
            if (checked) {
                root.cfg_LocationMode = 1;
            }
        }
    }

    // --- automatic mode: read-only view of the cached location ---
    QQC2.Label {
        Kirigami.FormData.label: "Position détectée :"
        visible: root.cfg_LocationMode === 0
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        text: {
            if (!root.liveHasCache) {
                return "Pas encore détectée (elle le sera dès qu'Internet est disponible).";
            }
            var name = root.liveCachedName !== "" ? root.liveCachedName : "Lieu sans nom";
            return name + " (" + root.formatCoord(root.liveCachedLatitude) + ", "
                + root.formatCoord(root.liveCachedLongitude) + ")";
        }
    }

    // --- manual mode ---
    RowLayout {
        Kirigami.FormData.label: "Ville :"
        visible: root.cfg_LocationMode === 1
        spacing: Kirigami.Units.smallSpacing

        QQC2.TextField {
            id: cityField
            Layout.preferredWidth: Kirigami.Units.gridUnit * 12
            placeholderText: "ex. Lyon"
            // Handled here (event accepted) so Enter never reaches the dialog's buttons.
            Keys.onReturnPressed: root.startSearch()
            Keys.onEnterPressed: root.startSearch()
        }

        QQC2.Button {
            text: "Rechercher"
            icon.name: "search"
            enabled: cityField.text.trim() !== ""
            onClicked: root.startSearch()
        }

        QQC2.BusyIndicator {
            visible: root.searching
            running: root.searching
            Layout.preferredWidth: Kirigami.Units.iconSizes.medium
            Layout.preferredHeight: Kirigami.Units.iconSizes.medium
        }
    }

    QQC2.ComboBox {
        id: resultsCombo
        Kirigami.FormData.label: "Résultat :"
        visible: root.cfg_LocationMode === 1 && root.searchResults.length > 0
        Layout.preferredWidth: Kirigami.Units.gridUnit * 20
        model: root.searchResultTexts
        textRole: "text"
        onActivated: function (index) {
            root.applyResult(index);
        }
    }

    QQC2.Label {
        visible: root.cfg_LocationMode === 1 && root.searchStatus !== ""
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: root.searchStatus
    }

    QQC2.TextField {
        id: nameField
        Kirigami.FormData.label: "Nom du lieu :"
        visible: root.cfg_LocationMode === 1
        Layout.preferredWidth: Kirigami.Units.gridUnit * 12
        placeholderText: "ex. Lyon, France"
        onTextEdited: root.cfg_LocationName = text
    }

    QQC2.TextField {
        id: latField
        Kirigami.FormData.label: "Latitude :"
        visible: root.cfg_LocationMode === 1
        Layout.preferredWidth: Kirigami.Units.gridUnit * 8
        placeholderText: "ex. 45.7640"
        validator: RegularExpressionValidator {
            regularExpression: /^-?\d{0,2}([.,]\d{0,6})?$/
        }
        onTextEdited: {
            var v = root.parseCoord(text, 90);
            if (v !== null) {
                root.cfg_Latitude = v;
            }
        }
        onEditingFinished: text = root.formatCoord(root.cfg_Latitude)
    }

    QQC2.TextField {
        id: lonField
        Kirigami.FormData.label: "Longitude :"
        visible: root.cfg_LocationMode === 1
        Layout.preferredWidth: Kirigami.Units.gridUnit * 8
        placeholderText: "ex. 4.8357"
        validator: RegularExpressionValidator {
            regularExpression: /^-?\d{0,3}([.,]\d{0,6})?$/
        }
        onTextEdited: {
            var v = root.parseCoord(text, 180);
            if (v !== null) {
                root.cfg_Longitude = v;
            }
        }
        onEditingFinished: text = root.formatCoord(root.cfg_Longitude)
    }

    QQC2.Label {
        visible: root.cfg_LocationMode === 1
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.7
        font: Kirigami.Theme.smallFont
        text: (root.cfg_Latitude === 0 && root.cfg_Longitude === 0)
            ? "Aucune position définie : recherchez une ville ou saisissez les coordonnées (latitude nord positive, longitude est positive)."
            : "Latitude nord positive, longitude est positive (degrés décimaux)."
    }

    // =========================================================================================
    // Météo
    // =========================================================================================
    Kirigami.Separator {
        Kirigami.FormData.isSection: true
        Kirigami.FormData.label: "Météo"
    }

    QQC2.RadioButton {
        id: liveWeatherRadio
        Kirigami.FormData.label: "Source :"
        text: "Météo réelle (internet)"
        checked: root.cfg_WeatherMode !== 1
        QQC2.ButtonGroup.group: weatherGroup
        onToggled: {
            if (checked) {
                root.cfg_WeatherMode = 0;
                root.cfg_WeatherEnabled = true;
            }
        }
    }

    QQC2.RadioButton {
        id: manualWeatherRadio
        text: "Météo manuelle"
        checked: root.cfg_WeatherMode === 1
        QQC2.ButtonGroup.group: weatherGroup
        onToggled: {
            if (checked) {
                root.cfg_WeatherMode = 1;
            }
        }
    }

    // --- live weather ---
    QQC2.Label {
        visible: root.cfg_WeatherMode !== 1
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.7
        font: Kirigami.Theme.smallFont
        text: "Météo du lieu choisi ci-dessus (Open-Meteo), mise à jour toutes les 10 minutes. Sans connexion, le ciel se dégage peu à peu."
    }

    QQC2.CheckBox {
        id: weatherCheck
        visible: root.cfg_WeatherMode !== 1 && !root.cfg_WeatherEnabled
        text: "Utiliser la météo en ligne (sinon ciel dégagé)"
        checked: root.cfg_WeatherEnabled
        onToggled: root.cfg_WeatherEnabled = checked
    }

    RowLayout {
        visible: root.cfg_WeatherMode === 1
        Kirigami.FormData.label: "Ciel :"
        spacing: Kirigami.Units.smallSpacing

        QQC2.Slider {
            id: skySlider
            Layout.preferredWidth: Kirigami.Units.gridUnit * 10
            from: 1
            to: 5
            stepSize: 1
            snapMode: QQC2.Slider.SnapAlways
            value: root.cfg_ManualSkyLevel
            onMoved: { root.setSkyLevel(value); root.rebindNow(); }
        }

        QQC2.Label {
            text: Weather.levelName(root.cfg_ManualSkyLevel)
        }
    }

    QQC2.Label {
        visible: root.cfg_WeatherMode === 1
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.7
        font: Kirigami.Theme.smallFont
        text: root.skyDescriptions[Math.max(1, Math.min(5, root.cfg_ManualSkyLevel)) - 1]
    }

    RowLayout {
        visible: root.cfg_WeatherMode === 1
        Kirigami.FormData.label: "Précipitations :"
        spacing: Kirigami.Units.smallSpacing

        QQC2.Slider {
            id: precipSlider
            Layout.preferredWidth: Kirigami.Units.gridUnit * 10
            from: 0
            to: 4
            stepSize: 1
            snapMode: QQC2.Slider.SnapAlways
            value: root.cfg_ManualPrecipLevel
            onMoved: { root.cfg_ManualPrecipLevel = Math.min(Math.round(value), root.maxPrecip); root.rebindNow(); }
        }

        QQC2.Label {
            text: Weather.PRECIP_NAMES[root.cfg_ManualPrecipLevel]
        }

        QQC2.ComboBox {
            id: precipTypeCombo
            model: root.precipTypeChoices
            textRole: "text"
            currentIndex: root.indexIn(root.precipTypeChoices, root.cfg_ManualPrecipType)
            onActivated: function (index) {
                root.cfg_ManualPrecipType = root.precipTypeChoices[index].value;
            }
        }
    }

    QQC2.Label {
        visible: root.cfg_WeatherMode === 1 && root.precipHint !== ""
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        color: Kirigami.Theme.neutralTextColor
        font: Kirigami.Theme.smallFont
        text: root.precipHint
    }

    RowLayout {
        visible: root.cfg_WeatherMode === 1
        Kirigami.FormData.label: "Vent :"
        spacing: Kirigami.Units.smallSpacing

        QQC2.Slider {
            id: windSlider
            Layout.preferredWidth: Kirigami.Units.gridUnit * 10
            from: 0
            to: 3
            stepSize: 1
            snapMode: QQC2.Slider.SnapAlways
            value: root.cfg_ManualWindLevel
            onMoved: { root.cfg_ManualWindLevel = Math.round(value); root.rebindNow(); }
        }

        QQC2.Label {
            text: Weather.WIND_NAMES[root.cfg_ManualWindLevel]
        }

        QQC2.ComboBox {
            id: windFromCombo
            visible: root.cfg_ManualWindLevel > 0
            model: root.windFromChoices
            textRole: "text"
            currentIndex: root.indexIn(root.windFromChoices, root.cfg_ManualWindFrom)
            onActivated: function (index) {
                root.cfg_ManualWindFrom = root.windFromChoices[index].value;
            }
        }
    }

    QQC2.Label {
        visible: root.cfg_WeatherMode === 1 && root.cfg_ManualWindLevel > 0
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.7
        font: Kirigami.Theme.smallFont
        text: root.windHint(root.cfg_ManualWindFrom)
    }

    RowLayout {
        visible: root.cfg_WeatherMode === 1
        Kirigami.FormData.label: "Brouillard :"
        spacing: Kirigami.Units.smallSpacing

        QQC2.Slider {
            id: fogSlider
            Layout.preferredWidth: Kirigami.Units.gridUnit * 10
            from: 0
            to: 4
            stepSize: 1
            snapMode: QQC2.Slider.SnapAlways
            value: root.cfg_ManualFogLevel
            onMoved: { root.cfg_ManualFogLevel = Math.round(value); root.rebindNow(); }
        }

        QQC2.Label {
            text: Weather.FOG_NAMES[root.cfg_ManualFogLevel]
        }
    }

    RowLayout {
        visible: root.cfg_WeatherMode === 1
        Kirigami.FormData.label: "Orage :"
        spacing: Kirigami.Units.smallSpacing

        QQC2.Slider {
            id: stormSlider
            Layout.preferredWidth: Kirigami.Units.gridUnit * 10
            from: 0
            to: 2
            stepSize: 1
            snapMode: QQC2.Slider.SnapAlways
            value: root.cfg_ManualStormLevel
            onMoved: { root.cfg_ManualStormLevel = Math.min(Math.round(value), root.maxStorm); root.rebindNow(); }
        }

        QQC2.Label {
            text: Weather.STORM_NAMES[root.cfg_ManualStormLevel]
        }
    }

    QQC2.Label {
        visible: root.cfg_WeatherMode === 1 && root.stormHint !== ""
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        color: Kirigami.Theme.neutralTextColor
        font: Kirigami.Theme.smallFont
        text: root.stormHint
    }

    QQC2.Label {
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.7
        font: Kirigami.Theme.smallFont
        text: "Aurores polaires : indice Kp de la NOAA (services.swpc.noaa.gov), une requête par heure, sans donnée personnelle. Arc-en-ciel, étoiles filantes et aurores apparaissent d'eux-mêmes quand le ciel s'y prête."
    }

    // =========================================================================================
    // Heure, saison et phénomènes
    // =========================================================================================
    Kirigami.Separator {
        Kirigami.FormData.isSection: true
        Kirigami.FormData.label: "Heure, saison et phénomènes"
    }

    QQC2.CheckBox {
        id: forceTimeCheck
        Kirigami.FormData.label: "Heure :"
        text: "Forcer l'heure"
        checked: root.cfg_ForceTimeEnabled
        onToggled: root.cfg_ForceTimeEnabled = checked
    }

    RowLayout {
        enabled: root.cfg_ForceTimeEnabled
        spacing: Kirigami.Units.smallSpacing

        QQC2.SpinBox {
            id: hourSpin
            from: 0
            to: 23
            editable: true
            wrap: true
            value: Math.max(0, Math.min(23, Math.floor(root.cfg_ForceTime / 60)))
            textFromValue: function (value, locale) {
                return root.pad2(value);
            }
            valueFromText: function (text, locale) {
                var n = parseInt(text, 10);
                return isNaN(n) ? 0 : n;
            }
            onValueModified: root.cfg_ForceTime = value * 60 + minuteSpin.value
        }

        QQC2.Label {
            text: "h"
        }

        QQC2.SpinBox {
            id: minuteSpin
            from: 0
            to: 59
            editable: true
            wrap: true
            value: Math.max(0, Math.min(59, root.cfg_ForceTime % 60))
            textFromValue: function (value, locale) {
                return root.pad2(value);
            }
            valueFromText: function (text, locale) {
                var n = parseInt(text, 10);
                return isNaN(n) ? 0 : n;
            }
            onValueModified: root.cfg_ForceTime = hourSpin.value * 60 + value
        }

        QQC2.Label {
            text: "min"
        }
    }

    QQC2.ComboBox {
        id: seasonCombo
        Kirigami.FormData.label: "Saison :"
        Layout.preferredWidth: Kirigami.Units.gridUnit * 14
        model: root.seasonChoices
        textRole: "text"
        currentIndex: root.indexIn(root.seasonChoices, root.cfg_ForceSeason)
        onActivated: function (index) {
            root.cfg_ForceSeason = root.seasonChoices[index].value;
        }
    }

    QQC2.CheckBox {
        id: forceAuroraCheck
        Kirigami.FormData.label: "Forcer :"
        text: "Une aurore polaire"
        checked: root.cfg_ForceAurora
        onToggled: root.cfg_ForceAurora = checked
    }

    QQC2.CheckBox {
        id: forceMeteorsCheck
        text: "Une pluie d'étoiles filantes"
        checked: root.cfg_ForceMeteors
        onToggled: root.cfg_ForceMeteors = checked
    }

    QQC2.Label {
        Layout.maximumWidth: Kirigami.Units.gridUnit * 22
        wrapMode: Text.WordWrap
        opacity: 0.7
        font: Kirigami.Theme.smallFont
        text: "Visibles la nuit seulement, et cachées par les nuages comme en vrai (forcez l'heure, par exemple 23 h, pour les voir de jour)."
    }

    // =========================================================================================
    // Décor
    // =========================================================================================
    Kirigami.Separator {
        Kirigami.FormData.isSection: true
        Kirigami.FormData.label: "Décor"
    }

    QQC2.CheckBox {
        id: vegetationCheck
        Kirigami.FormData.label: "Éléments :"
        text: "Arbres et fleurs"
        checked: root.cfg_ShowVegetation
        onToggled: root.cfg_ShowVegetation = checked
    }

    QQC2.CheckBox {
        id: animationsCheck
        text: "Animations (nuages, arbres, pluie, neige, éclairs…)"
        checked: root.cfg_Animations
        onToggled: root.cfg_Animations = checked
    }

    }
    }

}

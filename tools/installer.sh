#!/usr/bin/env bash
# BitDay @VERSION@ — installateur pour KDE Plasma 6 (fond d'écran pixel art vivant).
#
#   bash BitDay-installer.sh                  installe (ou met à jour) BitDay et l'active sur tous les bureaux
#   bash BitDay-installer.sh --sans-activer   installe sans changer le fond d'écran actuel
#   bash BitDay-installer.sh --desinstaller   remet le fond d'écran image de Plasma et retire BitDay
#
# Tout se passe dans votre dossier personnel (~/.local/share/plasma/wallpapers/BitDay) : pas besoin de mot de passe.
# Le fond d'écran est contenu dans ce fichier même (archive à la fin) : aucun téléchargement.
set -euo pipefail

VERSION="@VERSION@"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/plasma/wallpapers/BitDay"
activate=1
uninstall=0

say() { printf '%s\n' "$*"; }
notify() { if command -v notify-send >/dev/null 2>&1; then notify-send -a BitDay "BitDay" "$1" >/dev/null 2>&1 || true; fi; }
fail() { say "Erreur : $*" >&2; notify "Échec : $*"; exit 1; }

for a in "$@"; do
    case "$a" in
        --sans-activer) activate=0 ;;
        --desinstaller) uninstall=1 ;;
        -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) fail "option inconnue « $a » (voir --help)" ;;
    esac
done

[ "$(id -u)" -ne 0 ] || fail "lancez ce script avec votre compte habituel, pas en root (sudo)."

# ---- outils de Plasma 6
QDBUS=""
for q in qdbus6 qdbus-qt6 qdbus; do
    if command -v "$q" >/dev/null 2>&1; then QDBUS="$q"; break; fi
done

plasma_major() {
    if ! command -v plasmashell >/dev/null 2>&1; then echo 0; return; fi
    plasmashell --version 2>/dev/null | sed -n 's/^plasmashell \([0-9]*\).*/\1/p' | head -n 1
}

# script Plasma (évalué par plasmashell), appliqué à tous les bureaux
plasma_script() {
    [ -n "$QDBUS" ] || return 1
    "$QDBUS" org.kde.plasmashell /PlasmaShell org.kde.PlasmaShell.evaluateScript "$1" >/dev/null 2>&1
}

wait_plasma() {   # attend que plasmashell réponde sur D-Bus (20 s au plus)
    [ -n "$QDBUS" ] || { sleep 5; return 0; }
    for _ in $(seq 1 40); do
        if "$QDBUS" org.kde.plasmashell /PlasmaShell >/dev/null 2>&1; then sleep 1; return 0; fi
        sleep 0.5
    done
    return 1
}

restart_plasma() {
    if systemctl --user is-active --quiet plasma-plasmashell 2>/dev/null; then
        systemctl --user restart plasma-plasmashell
    elif command -v kquitapp6 >/dev/null 2>&1; then
        kquitapp6 plasmashell >/dev/null 2>&1 || true
        (setsid plasmashell >/dev/null 2>&1 &)
    else
        say "Redémarrez votre session pour que Plasma prenne BitDay en compte."
        return 1
    fi
    wait_plasma
}

# ---- désinstallation
if [ "$uninstall" -eq 1 ]; then
    if [ ! -d "$DEST" ]; then say "BitDay n'est pas installé ($DEST)."; exit 0; fi
    plasma_script 'desktops().forEach(function (d) { if (d.wallpaperPlugin === "BitDay") d.wallpaperPlugin = "org.kde.image"; });' || true
    rm -rf "$DEST/contents" "$DEST/metadata.json"
    rmdir "$DEST" 2>/dev/null || say "Dossier conservé (il contient d'autres fichiers) : $DEST"
    restart_plasma || true
    say "BitDay est désinstallé ; le fond d'écran image de Plasma est remis."
    notify "BitDay est désinstallé."
    exit 0
fi

# ---- installation
major="$(plasma_major)"
if ! [ "${major:-0}" -ge 6 ] 2>/dev/null; then
    fail "BitDay a besoin de KDE Plasma 6 (plasmashell introuvable ou trop ancien)."
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
line=$(awk '/^__ARCHIVE_BITDAY__$/ { print NR + 1; exit 0 }' "$0")
[ -n "$line" ] || fail "archive introuvable dans ce fichier (téléchargement incomplet ?)."
tail -n +"$line" "$0" | tar -xz -C "$tmp" || fail "archive illisible (fichier abîmé ?)."
if [ ! -f "$tmp/metadata.json" ] || [ ! -f "$tmp/contents/ui/main.qml" ]; then fail "archive incomplète."; fi

mkdir -p "$DEST"
rm -rf "$DEST/contents"
cp -a "$tmp/contents" "$tmp/metadata.json" "$DEST/"
say "BitDay $VERSION copié dans $DEST"

if restart_plasma; then
    if [ "$activate" -eq 1 ]; then
        if plasma_script 'desktops().forEach(function (d) { d.wallpaperPlugin = "BitDay"; });'; then
            say "BitDay est activé sur tous les bureaux."
        else
            say "Pour l'activer : clic droit sur le bureau → Configurer le bureau et le fond d'écran → Type : BitDay."
        fi
    fi
fi
say "Réglages : clic droit sur le bureau → Configurer le bureau et le fond d'écran."
notify "BitDay $VERSION est installé."
exit 0

__ARCHIVE_BITDAY__

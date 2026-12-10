# BitDay Dynamic Wallpaper

A living pixel-art wallpaper for **KDE Plasma 6**. The scene follows your local time, the real position of the sun and the moon, the seasons and the **live weather** where you are: clouds, rain, snow, hail, fog, storms, wind, rainbows, auroras and shooting stars.

*Français plus bas.*

## Based on BitDay for Plasma

This project is based on [BitDay for Plasma](https://github.com/TaylanTatli/BitDay) by **TaylanTatli**, which switches between 12 BitDay paintings during the day. BitDay Dynamic Wallpaper rewrites it to make it much more dynamic and focused on live weather:

- the paintings are split into layers and redrawn every minute, so the day goes by smoothly instead of in 12 steps;
- real sun and moon (position, moon phase) computed from your location;
- live weather from [Open-Meteo](https://open-meteo.com/) (no account, no API key): sky level, precipitation, wind direction and strength, fog, storms;
- animated clouds, rain, snow, hail, lightning, trees swaying in the wind and seasonal vegetation;
- rainbows, northern lights (NOAA Kp index) and meteor showers when the sky allows it;
- landscape and portrait screens, any number of monitors, any scaling;
- a settings page to force the time, the season or a manual weather.

Without an internet connection the wallpaper keeps running with a clear sky.

## Install

1. Download `BitDay-<version>-installer.sh` from the [latest release](https://github.com/AllanLarry1807/BitDay_Dynamic_Wallpaper/releases/latest).
2. Open a terminal in your Downloads folder and run:

   ```bash
   bash BitDay-*-installer.sh
   ```

The installer copies the wallpaper to `~/.local/share/plasma/wallpapers/BitDay` (no password needed), restarts Plasma and applies BitDay to every screen.

Options: `--sans-activer` installs without changing your current wallpaper; `--desinstaller` removes BitDay and puts back the default Plasma image wallpaper.

You can also install the bare package `BitDay-<version>.tar.gz` with `kpackagetool6 -t Plasma/Wallpaper -i BitDay-<version>.tar.gz`. You can also install it from a clone of this repository with `kpackagetool6 -t Plasma/Wallpaper -i package`.

**Requirements:** any Linux distribution with KDE Plasma 6 (X11 or Wayland). Plasma 5 is not supported.

**Settings:** right-click the desktop → *Configure Desktop and Wallpaper…*

## Repository layout

| Path | Content |
| --- | --- |
| `package/` | the Plasma wallpaper itself (`metadata.json`, QML and JavaScript) |
| `tools/installer.sh` | installer template |
| `tools/build_installer.sh` | builds the release files into `dist/` |
| `tools/build_assets.py` | design-time only: splits the paintings in `tools/art/` into the layers embedded in `package/contents/code/` (run with Blender) |

## Contributions

This repository is not open to contributions: pull requests and issues are disabled. You are free to fork it and improve your own copy under the terms of the license.

## License

The code is released under the [GNU General Public License v3.0](LICENSE).

The 12 paintings in `tools/art/` and the layers derived from them come from the [BitDay](https://bitday.me/) wallpaper set. They remain the work of their author and are not covered by the GPL.

---

## Français

Un fond d'écran pixel art vivant pour **KDE Plasma 6**. La scène suit votre heure locale, la vraie position du soleil et de la lune, les saisons et la **météo en direct** chez vous : nuages, pluie, neige, grêle, brouillard, orages, vent, arcs-en-ciel, aurores boréales et étoiles filantes.

Ce projet se base sur [BitDay for Plasma](https://github.com/TaylanTatli/BitDay) de **TaylanTatli**. Il l'a réécrit pour le rendre beaucoup plus dynamique et orienté vers la météo en direct :
- la scène est redessinée chaque minute au lieu de passer d'une image à l'autre ;
- la météo vient d'[Open-Meteo](https://open-meteo.com/), sans compte ni clé ;
- tout s'anime : nuages, précipitations et arbres dans le vent.

Sans connexion Internet, le ciel reste dégagé.

### Installation

1. Téléchargez `BitDay-<version>-installer.sh` depuis la [dernière version](https://github.com/AllanLarry1807/BitDay_Dynamic_Wallpaper/releases/latest).
2. Ouvrez un terminal dans votre dossier Téléchargements et lancez :

   ```bash
   bash BitDay-*-installer.sh
   ```

L'installeur copie le fond d'écran dans votre dossier personnel, sans mot de passe. Il relance ensuite Plasma et applique BitDay sur tous vos écrans.

Options : `--sans-activer` installe sans changer votre fond d'écran actuel. `--desinstaller` retire BitDay et remet le fond d'écran de Plasma par défaut.

Il faut une distribution Linux avec KDE Plasma 6 (X11 ou Wayland) ; Plasma 5 n'est pas pris en charge.

Pour les réglages : clic droit sur le bureau → *Configurer le bureau et le fond d'écran…*

### Contributions et licence

Ce dépôt n'accepte pas de contributions : les pull requests et les issues sont désactivées. Vous pouvez librement le forker et améliorer votre propre copie, dans le respect de la licence.

Le code est sous licence [GPL v3.0](LICENSE). Les 12 peintures et les calques qui en sont tirés viennent de [BitDay](https://bitday.me/) : elles restent l'œuvre de leur auteur et ne sont pas couvertes par la GPL.

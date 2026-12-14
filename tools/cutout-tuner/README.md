# Cutout Tuner

Damit setzt du die **Ausschnitte** in der FullView-Karte am PC. Durch einen Ausschnitt sieht man, was das Kombi darunter zeichnet: M-Logo, Fahrerassistenz-Symbole, Ampel und so weiter. Die Vorschau zeichnet die Karte mit **demselben Masken-Shader**, den cluster-render im Auto kompiliert (aus `native/fullview-patch.js`). Die Kontur in der Vorschau ist also exakt die im Auto.

```
node tools/cutout-tuner/server.js        # dann http://127.0.0.1:8765 öffnen
```

## Ablauf

1. **Fotos laden.** Am besten ein Fullscreen-Foto von LiveCockpit und ein Foto vom Original-Layout, beide aus derselben Position.
2. **Fullscreen-Foto ausrichten.** Auf „Ausrichten“ klicken und die 4 Punkte ziehen, bis der Kartenrand im Foto auf der Kontur der Vorschau liegt.
   - Mit `Alt` + Ziehen setzt du einen Punkt erst auf ein Merkmal im Foto, zum Beispiel die „260“ oder das M-Logo. Danach ziehst du ihn ohne `Alt` an die richtige Stelle.
3. **Original-Foto ausrichten.** Dieses Foto auf das ausgerichtete Fullscreen-Foto legen. Referenz sind die Skalen der Rundinstrumente, die in beiden Fotos gleich sind. Die Deckkraft hilft dabei.
4. **Ausschnitte über die Symbole ziehen.** Es gehen maximal 6 aktive Ausschnitte. Die weiche Kante gilt für alle.
5. **Speichern.** Die Werte landen in `cutouts.local.json`, die Datei ist nicht im Git. Alternativ als `cutouts.json` exportieren.

## Live am Auto

Mit Laptop per ENET und SSH (Root-Key wie bei MGU-SSH) „Live senden“ anhaken. Jede Änderung wird dann als `cutouts.json` in den Datenordner der App geschrieben. LiveCockpit liest die Datei etwa jede Sekunde neu und schickt die Ausschnitte sofort an cluster-render. Es ist **kein Release und kein Neustart** nötig. „App-Log“ zeigt, ob die App die Datei geladen hat (`cutouts: loaded …`).

Voraussetzung: **LiveCockpit 0.1.40 und cluster-render 2.9.18.** Das erkennt man an `hostCuts=6` in der Log-Zeile `cluster-render ready`. Ältere cluster-render-Versionen ignorieren die Ausschnitte, die App fällt dann auf die alte M-Logo-Tasche zurück.

Umgebungsvariablen (optional):

| Variable | Standard |
|---|---|
| `LC_HU_HOST` | `169.254.68.60` |
| `LC_HU_KEY` | `~/Desktop/MGU-SSH/data/assets/05_SSH_ROOT_KEY.pem` (oder der Pfad unter `Downloads/MGU/ssh/…`) |
| `LC_HU_FILE` | `/var/opt/public/oap/oap_12241/data/cutouts.json` |

Wenn du `cutouts.json` am Auto löschst, nutzt die App wieder die Standardwerte (nur M-Logo).

## Protokoll (cluster-render 2.9.18+)

Der Host-Op bekommt zusätzlich zu `mask_mode` und `mask_feather`:

- `mask_cuts`: `"x y w h x y w h …"`, bis zu 6 Rechtecke in Pixeln des Ziels (1920×720). Darin wird die Karte durchsichtig, mit abgerundeten Ecken.
- `mask_cut_soft`: 0 bis 64, um so viele Pixel blendet die Karte nach außen wieder ein.

Ob cluster-render das kann, meldet es im Hello mit `host_cuts: 6`.

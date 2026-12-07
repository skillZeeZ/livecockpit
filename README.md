# LiveCockpit für BMW iDrive 7 (`livecockpit`)

Große CarPlay-Karte im Kombiinstrument (KOMBI4), mit Aussparung um die Rundinstrumente,
dazu digitale Geschwindigkeit, Trip-Karte rechts und Ankunftszeit unten. Sonst nichts.

LiveCockpit ist ein Fork von **[Cockpit+](https://github.com/Hyperionism/idrive7-cockpit-plus)**
von Hyperionism (Stand v0.9.24) und steht wie dieses unter der **GPL-3.0**.

> **Status:** in Entwicklung, noch **nicht im Auto getestet**. Vor Installation die
> Konfiguration sichern. **Niemals `mgu-store` oder `mgu-deploy` deinstallieren.**

## Was anders ist als bei Cockpit+

- **Eigene App:** ID `livecockpit`, Titel „LiveCockpit“. Kann nicht mit Cockpit+ verwechselt werden
  und überschreibt es nicht.
- **Deutsch** als Standardsprache, sowohl im Menü als auch bei den Anzeigen im Kombi.
  Englisch und Chinesisch bleiben wählbar. Auf deutschen Fahrzeugen wird Deutsch automatisch erkannt (`de_DE`).
- **Reduzierte Standardwerte:** große Karte, Geschwindigkeit (wie BMW-Tacho), Trip-Karte rechts,
  Ankunftszeit unten. Medienkarte, Reifendruck, Abbiegehinweis, Eckanzeigen, Gang, Bremsanzeige,
  Innentemperatur, Warnungen und HUD-Änderungen sind standardmäßig aus und lassen sich im Menü einschalten.

## Installation (MGU Store, Releases-Quelle)

1. iDrive mit WLAN oder Handy-Hotspot verbinden, **MGU Store → Sources** öffnen.
2. Quelle vom Typ **Releases** hinzufügen: `skillZeeZ/livecockpit`.
   Andere Quellen, die `cluster-render` oder `waze-on-cluster` enthalten, vorher deaktivieren.
3. **LiveCockpit** installieren. `cluster-render`, `waze-on-cluster` und `cockpit-fullview`
   werden automatisch als Abhängigkeiten mitinstalliert.
4. iDrive einmal neu starten (Lautstärkeknopf ca. 30 Sekunden gedrückt halten).

## Fahrzeugfreigabe (kontrolliertes Ausrollen)

LiveCockpit zeichnet nur auf freigegebenen Fahrzeugen. Auf allen anderen bleibt die App inaktiv,
und das Kombiinstrument zeigt die Original-Anzeigen.

**Neues Auto freigeben**
1. LiveCockpit auf dem Auto installieren. Im LiveCockpit-Menü steht dann
   „Fahrzeug nicht freigegeben – Freigabecode: XXXX-XXXX-XXXX“.
2. Auf GitHub **Actions → „Fahrzeug freigeben / sperren“ → Run workflow** öffnen und Aktion
   `freigeben`, den Freigabecode und optional eine Bezeichnung eintragen.
   **Die Bezeichnung ist öffentlich**, also keine Namen und keine VIN eintragen.
3. Sobald das Auto das nächste Mal online ist, holt es die neue Liste und schaltet sich frei.
   Die Liste wird beim Start und danach alle 6 Stunden abgerufen.

**Sperren:** genauso, mit Aktion `sperren`. Das wirkt, sobald das Auto die Liste das nächste Mal abruft.

**Wie es funktioniert**
- Der Freigabecode ist ein gekürzter SHA-256-Hash der VIN. Die VIN wird nur lesend per UDS
  (`22 F1 90`) abgefragt und weder gespeichert noch gesendet.
- Die Liste (`allowlist/vehicles.json`) wird mit ECDSA P-256 signiert. Die App nimmt nur Listen an,
  die zum öffentlichen Schlüssel in `apps/livecockpit/gate_key.js` passen. Eine ältere Liste
  (kleinere `seq`) wird nie angenommen, damit eine Sperre nicht rückgängig gemacht werden kann.
- Die zuletzt gültige Liste wird im Auto gespeichert. Freigegebene Autos laufen also auch offline weiter.
  Ein neues Auto braucht einmal Internet.
- Der private Schlüssel liegt **nur** als Repository-Secret `GATE_PRIVATE_KEY` vor und nie im Repository.

**Lokal:** `node tools/gate/gate.js code|add|remove|list|sign|verify` (siehe Kopf der Datei).

Die Freigabe ist eine Kontrolle für das Ausrollen, kein Kopierschutz: Der Quellcode ist GPL-3.0 und öffentlich.

## Lokal bauen und testen

```
python3 tools/i18n/make_de.py --check          # deutschen Katalog erzeugen und Vollständigkeit prüfen
python3 vendor/cauliflowermossgrape-idrive7-apps/kit/tools/build.py --app-root . --language de --stub-sdk livecockpit
REQUIRE_DIST=1 node test/run_tests.js
node test/fullview_companion_test.js
node test/vehicle_gate_test.js
npm run bench                                  # Desktop-Vorschau
```

Unter Windows die Tests in PowerShell laufen lassen: Das `tar` von Git Bash versteht
Laufwerkspfade wie `C:\...` nicht.

Die deutschen Texte stehen in `tools/i18n/de_source.py` und werden nach
`vendor/.../kit/runtime/locales/de.json` geschrieben.

## Herkunft, Lizenzen und Danksagung

LiveCockpit basiert auf der Arbeit von:

- [`Hyperionism/idrive7-cockpit-plus`](https://github.com/Hyperionism/idrive7-cockpit-plus) (Cockpit+): App, FullView-Patch, Release-Pipeline
- [`chyiz/idrive7-cluster-plus`](https://github.com/chyiz/idrive7-cluster-plus)
- [`cauliflowermossgrape/idrive7-apps`](https://github.com/cauliflowermossgrape/idrive7-apps): App-Kit
- [`robertnisipeanu/idrive-apps`](https://github.com/robertnisipeanu/idrive-apps): `cluster-render`, `waze-on-cluster`, Maps on cluster
- [`robertnisipeanu/mgu-store`](https://github.com/robertnisipeanu/mgu-store): MGU Store, `mgu-render`

Lizenzen:
- `livecockpit`, `waze-on-cluster`, `robertn_waze_cluster`: **GPL-3.0-only / GPL-3.0-or-later**
- `cluster-render`: Client, Protokoll und Kit **MPL-2.0**, Dienst **GPL-3.0-or-later**
- `mgu-render`: **GPL-3.0 / MIT**

Die vollständige Git-Historie von Cockpit+ ist in diesem Repository erhalten. Die Änderungen von
LiveCockpit stehen in den Commits ab „LiveCockpit:“. Die Original-README liegt unter
[`docs/UPSTREAM_README_Cockpit+.md`](docs/UPSTREAM_README_Cockpit+.md).

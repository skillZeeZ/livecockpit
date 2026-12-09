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

## Installation (nur freigegebene Fahrzeuge)

LiveCockpit wird wie bei IterioDev über eine **persönliche Katalog-Adresse** pro Fahrzeug installiert.
Ohne diese Adresse findet der MGU Store nichts: Die Pakete liegen nicht in öffentlichen Releases.

1. Der Betreiber gibt das Fahrzeug frei (siehe unten) und schickt die persönliche Adresse:
   `https://skillzeez.github.io/livecockpit/c/<…>.json`
2. iDrive mit WLAN oder Handy-Hotspot verbinden, **MGU Store → Sources → Quelle hinzufügen → HTTPS** und
   die Adresse eintragen. **Die Adresse nicht weitergeben**, sie gilt nur für dieses Auto.
3. **Nur wenn „Karten im Kombi“ schon aus der Quelle `idrive-apps` installiert ist:** diese Quelle im
   MGU Store unter **Sources** entfernen. **Keine App deinstallieren**: Was installiert ist, bleibt installiert.
   LiveCockpit bringt eigene Ausgaben von „Cluster renderer“, „Maps on cluster“ und „Karten im Kombi“ mit
   und übernimmt sie im nächsten Schritt an Ort und Stelle. (Der Store lässt eine Komponente nur von der
   Quelle aktualisieren, aus der sie kam; ohne diesen Schritt bliebe die große Karte aus.)
4. **LiveCockpit** installieren. `cluster-render`, `waze-on-cluster`, „Karten im Kombi“ und
   `LiveCockpit FullView` kommen automatisch mit bzw. werden aktualisiert.
5. iDrive einmal neu starten (Lautstärkeknopf ca. 30 Sekunden gedrückt halten).

Läuft etwas aus einer fremden Quelle, sagt die Statuszeile im LiveCockpit-Menü genau, was zu tun ist.

## Fahrzeugfreigabe (kontrolliertes Ausrollen)

Zwei Sperren arbeiten zusammen:
- **Installation:** Nur freigegebene Autos haben eine Katalog-Adresse (GitHub Pages, `pages.yml`).
- **Laufzeit:** LiveCockpit liest die VIN und zeichnet nur, wenn das Auto auf der signierten Freigabeliste
  steht. Auch eine weitergegebene Adresse oder ein selbst gebautes Paket bleibt so auf fremden Autos inaktiv.

**Neues Auto freigeben**
1. VIN des Autos besorgen und lokal den Freigabecode berechnen: `node tools/gate/gate.js code <VIN>`
   (bei einem Auto mit installiertem LiveCockpit steht er auch im Menü).
2. Auf GitHub **Actions → „Fahrzeug freigeben / sperren“ → Run workflow**: Aktion `freigeben`,
   Freigabecode und optional eine Bezeichnung. **Die Bezeichnung ist öffentlich**, also keine Namen und keine VIN.
3. Danach läuft „Katalog-Adressen veröffentlichen“ automatisch (ca. 1 Minute).
4. Persönliche Adresse lokal berechnen und dem Fahrer schicken:
   `node tools/gate/gate.js catalog-url <Freigabecode oder VIN>`

**Sperren:** genauso, mit Aktion `sperren`. Die Katalog-Adresse verschwindet mit dem nächsten Deploy,
und LiveCockpit schaltet sich ab, sobald das Auto die Liste das nächste Mal abruft.

**Wie es funktioniert**
- Freigabecode = gekürzter SHA-256-Hash der VIN. Die VIN wird nur lesend per UDS (`22 F1 90`) abgefragt
  und weder gespeichert noch gesendet.
- Die Freigabeliste (`allowlist/vehicles.json`) ist mit ECDSA P-256 signiert. Die App nimmt nur Listen an,
  die zum öffentlichen Schlüssel in `apps/livecockpit/gate_key.js` passen, und nie eine ältere (`seq`).
- Katalog-Adresse = HMAC-SHA256(`CATALOG_PEPPER`, Freigabecode), gekürzt auf 12 Zeichen (60 Bit). Der Freigabecode ist öffentlich,
  das Geheimnis nicht. Daher kann niemand aus der öffentlichen Liste eine Adresse ableiten.
- Geheimnisse liegen **nur** als Repository-Secrets `GATE_PRIVATE_KEY` und `CATALOG_PEPPER` vor, das Pepper
  zusätzlich lokal in `~/livecockpit-private/` (für `catalog-url`). Nie ins Repository.
  Geht das Pepper verloren: `gate.js pepper-new`, Secret neu setzen. Dann ändern sich **alle** Adressen.
- Releases auf GitHub enthalten nur Versionshinweise. Die Pakete liegen im Entwurf `packages` (nicht öffentlich).

Die Freigabe ist eine Kontrolle für das Ausrollen, kein Kopierschutz: Der Quellcode ist GPL-3.0 und öffentlich.

## Lokal bauen und testen

```
python3 tools/i18n/make_de.py --check          # deutschen Katalog erzeugen und Vollständigkeit prüfen
python3 vendor/cauliflowermossgrape-idrive7-apps/kit/tools/build.py --app-root . --language de --stub-sdk livecockpit
REQUIRE_DIST=1 node test/run_tests.js
node test/fullview_companion_test.js
node test/vehicle_gate_test.js
node test/install_gate_test.js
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

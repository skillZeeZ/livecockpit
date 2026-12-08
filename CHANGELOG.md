# Changelog

## LiveCockpit 0.1.4

- **Geschwindigkeit deckungsgleich mit dem BMW-Kombi** (vermessen an Fotos des Originals und
  BMW-Referenzmaterial): „km/h“ sitzt höher, wie im Original über der Ziffern-Oberkante. Die Linie
  darüber ist jetzt eine durchgehende Linie auf einer Höhe mit schräger Kerbe (vorher war das
  rechte Stück versetzt) und etwas kräftiger.

## LiveCockpit 0.1.3

- **Installation nur für freigegebene Fahrzeuge** (wie IterioDev): jedes Auto hat eine eigene
  Katalog-Adresse als HTTPS-Quelle im MGU Store. Öffentliche Releases enthalten keine Pakete mehr.
- **Neues App-Logo:** Kombi-Silhouette mit beiden Skalen und Navigationsroute.

## LiveCockpit 0.1.2

- **Geschwindigkeit im BMW-Stil:** kräftigere Ziffern, dünne Linie darüber, „km/h“ in normaler
  Schrift oben rechts an der Zahl.
- **Trip-Karte:** größere Schrift wie die BMW-Karte, Einheiten nicht mehr verkleinert, größere Symbole.
- **Ankunftszeit** steht im BMW-Stil oben in der Trip-Karte (Zielflagge). Unten in der Mitte zeigt BMW
  Check-Control-Meldungen wie „Tür offen“, dort hat sich die Ankunftszeile überlagert.
- **Neue Effizienz-Seite** (BC-Taste, nach der Trip-Karte): aktueller Verbrauch in Blau mit Balken
  (l/h im Stand, „Schubbetrieb“ bei Schubabschaltung), darunter Ø ab Start und Ø ab Tanken.
- **Menü übersichtlicher:** Kombi → Kombi-Stil, Karte & Navigation, Geschwindigkeitsanzeige,
  Widgets rechts, Zusatzanzeigen, Positionen.

## LiveCockpit 0.1.1 (erster Test im Auto)

- **Kombi-Stil „BMW-Original“** (neu, Standard): Trip-Karte wie die BMW-Bordcomputer-Karte
  (Reichweite, Strecke, Ø-Verbrauch, Ø-Geschwindigkeit in weißer BMW-Schrift), Ankunftszeile ohne
  Rahmen und Farbe. „Cockpit+ (farbig)“ bleibt in den Einstellungen wählbar.
- **Deutsch als Standard** auch für Kombi-Anzeigen und Menüzeilen: Das iDrive meldet der App seine
  Sprache nicht, deshalb fiel „auto“ bisher auf Englisch zurück.
- **BMW-Schrift:** LiveCockpit FullView 1.2.0 gibt LiveCockpit Lesezugriff auf die Original-Schrift
  des Autos (statt Ersatzschrift Ubuntu).
- **Fahrzeugfreigabe online:** Abruf der Freigabeliste funktioniert jetzt im Auto (Node 8, DNS über
  den Uplink von mgu-uplink).

## LiveCockpit 0.1.0 (Teststand, noch nicht im Auto geprüft)

Basis: Cockpit+ v0.9.24 von Hyperionism.

- Eigene App `livecockpit` (Titel „LiveCockpit“), läuft neben Cockpit+.
- Deutsche Oberfläche (Menü und Anzeigen); in deutschen Fahrzeugen automatisch Deutsch.
- Reduzierte Standardwerte: große Karte, Geschwindigkeit wie BMW-Tacho, Trip-Karte, Ankunftszeit.
- Fahrzeugfreigabe: LiveCockpit zeichnet nur auf Autos, deren Freigabecode auf der signierten
  Online-Liste steht (Actions → „Fahrzeug freigeben / sperren“).

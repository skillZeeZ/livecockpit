# Changelog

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

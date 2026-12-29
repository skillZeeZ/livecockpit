# Changelog

## LiveCockpit 0.1.62

- **Nach dem Update die Headunit einmal neu starten.** Enthält auch 0.1.60 (Satellitenkarte) und 0.1.61 (Hybride).
- **Menü in der Sprache des Autos:** Das LiveCockpit-Menü erscheint jetzt in der Sprache, die im iDrive eingestellt
  ist. Bisher bekamen alle Sprachen außer Deutsch und Chinesisch das englische Menü. Kombi, HUD und Einstellungsseiten
  folgen der Fahrzeugsprache, sobald die Headunit sie meldet; sonst gilt die Einstellung „Anzeigesprache“.
- **Neue Sprachen:** Englisch, Deutsch, Französisch, Italienisch, Spanisch, Portugiesisch, Niederländisch, Schwedisch,
  Dänisch, Norwegisch, Finnisch, Polnisch, Tschechisch, Slowakisch, Slowenisch, Ungarisch, Rumänisch, Griechisch,
  Türkisch, Russisch, Ukrainisch, Chinesisch (vereinfacht/traditionell). Unter „Anzeigesprache“ einzeln wählbar.
  Andere iDrive-Sprachen zeigen Englisch. Die Übersetzungen sind maschinell und nicht muttersprachlich geprüft.
- Die Fahrtkarte („Werte ab …“) und die Ankunftszeit (Std./Min.) waren fest auf Deutsch und folgen jetzt der Sprache.
- Die App fragt die Sprache beim Start, nach 5 und 30 Sekunden und dann alle 3 Minuten erneut ab. Im Log steht einmal,
  was die Headunit dazu meldet („language probes“).

## LiveCockpit 0.1.61

- **Plug-in-Hybride und Elektroautos: Verbrauch auch beim elektrischen Fahren.** Bisher blieb die Seite „Effizienz“
  im BMW-Design leer, solange der Motor aus war, und die Durchschnitte zählten nur Kilometer mit laufendem Motor.
  - Aktueller Stromverbrauch in der eingestellten Einheit, im Stand im BMW-Design die Leistung in kW.
  - Durchschnitt „seit Start“ und „seit Tanken“ für Benzin und Strom, beide über alle gefahrenen Kilometer.
    Zurückgewonnene Energie wird abgezogen, Laden an der Steckdose zählt nicht als Verbrauch.
  - Gebogene Anzeige: Ø-Zeiger auch beim elektrischen Fahren und die elektrisch gefahrenen Kilometer (eDRIVE).
  - Der bisherige Wert „seit Tanken“ enthielt die elektrischen Kilometer nicht und beginnt bei Hybriden einmal neu.
  - Behoben: Die angezeigte Batterieleistung (kW) konnte nach etwa zehn Minuten elektrischem Fahren völlig falsch werden.
- **Alle Autos: Der Durchschnitt „seit Tanken“ bleibt jetzt über Neustarts erhalten.** Bisher setzten ihn die
  Beispielwerte, die beim Start bis zum ersten Fahrzeugsignal laufen, bei vielen Reichweiten jedes Mal zurück.
  Auch im Durchschnitt „seit Start“ zählen diese Beispielwerte nicht mehr mit.
- Sonst ändert sich bei Benzinern und Dieseln an der Anzeige nichts.
- „Logs senden“ enthält bei Hybriden unsere Verbrauchswerte und die des Autos zum Vergleich.

## LiveCockpit 0.1.60

- **Satellitenkarte im Kombi (neu, ab Werk aus):** Google Maps zeichnet Satellit nur für den Mittelbildschirm. LiveCockpit
  kann einen Ausschnitt davon an die Stelle der Handykarte im Kombi setzen. Einstellung unter „Karte & Navigation“:
  Aus / Nur wenn dort Satellit an ist / Immer, solange CarPlay vorne ist; der Ausschnitt lässt sich verschieben.
  Sobald CarPlay nicht mehr vorne ist, der Rückwärtsgang eingelegt wird oder ein Kamerabild kommt, ist die normale
  Karte wieder da. Geht nicht zusammen mit der Karte im Head-up-Display.
- Dafür läuft im FullView-Begleiter (1.3.0) ein kleiner Dienst. **Nach dem Update die Headunit einmal neu starten.**
- Unsere Builds: cluster-render 2.9.22 (ein zweites Kartenbild darf vor der Handykarte liegen).

## LiveCockpit 0.1.59

- **FullView-Karte verschwindet wieder unter den Rundinstrumenten:** in 0.1.58 lag sie als großes Rechteck über
  BMWs Anzeigen. Die Ausblendung am Rand griff nach dem Umstieg auf Roberts neuen Stand nicht mehr, wenn die Karte
  nur gepackt gezeichnet wird (always_packed, bei uns Standard).
- Eine Route im BMW-Navi nimmt die Handykarte nur noch weg, wenn „BMW-Navi hat Vorrang“ eingeschaltet ist.
- FullView startet auch, während BMWs Assistenzansicht im Kombi zu sehen ist.
- Karten im Kombiinstrument: Position, Größe und Beispiel der Abbiegekarte sind bei der großen Karte ausgegraut. Dort
  zeichnet Apple die Abbiegekarte selbst, die Regler hatten keine Wirkung.
- Unsere Builds: cluster-render 2.9.21, waze-on-cluster 2.9.15, App 2.9.15.

## LiveCockpit 0.1.58

- **Karte im Kombi auf Roberts aktuellem Stand** (Maps on cluster 0.11.4 / waze-on-cluster 0.21.2 /
  cluster-render 0.11.2, vorher 0.6/0.14/0.8): neue Einstellungsseite mit iDrive-Auswahllisten und
  Vorschaubildern, Kartenfarben (Auto/Hell/Dunkel), gleiche Kartenansicht auf beiden Bildschirmen,
  Größe der Abbiegekarte, Ankunftszeit im iDrive-Uhrzeitformat, Karte weicht BMWs eigener Zielführung.
  Unsere Builds: cluster-render 2.9.20, waze-on-cluster 2.9.14, App 2.9.14.
- FullView bleibt: 1632x720, Ausschnitte für Rundinstrumente/Symbole, Apples Abbiegekarte + ETA-Pille,
  wählbarer sicherer Bereich, Android-Auto-Pille sichtbar, Logs senden.
- Die eigene „Diashow“-Korrektur entfällt: waze-on-cluster beendet ein Bild jetzt selbst 8 ms nach dem
  letzten Paket.
- Ohne FullView fragt CarPlay jetzt (wie bei Robert) nur die reine Karte an.

## LiveCockpit 0.1.57

- **Gebogene Verbrauchsanzeige** (aus Hyperionism Cockpit+ v0.9.29) auf der Effizienz-Seite (BC-Taste): Bogen mit
  Momentanverbrauch, Ø-Zeiger (folgt „Werte ab“), Schubbetrieb/Rekuperation, unten Zeit, Ø-Tempo, Strecke.
  Der Balken folgt dem Momentanwert, die Zahl dem ruhigen 1-s-Wert. Einstellung „Verbrauchsanzeige“:
  Gebogene Anzeige (Standard) oder BMW-Original.
- **Neue Reifen-Kachel (Vehicle Health):** Auto von oben mit Druck und Temperatur je Rad, darunter 12V, Öl bzw.
  HV-Batterie und Getriebe; neue Warnanzeige bei Reifendruck.

## LiveCockpit 0.1.56

- **Verbrauch zeigte 30–40 l/100 km bei normaler Fahrt:** Der Einspritzzähler wird gegen den
  Kraftstoffdurchfluss des Motorsteuergeräts geeicht. Bisher wurde dafür der letzte DME-Wert bei jedem
  Bild erneut benutzt, auch Sekunden später, wenn schon beschleunigt oder gerollt wurde; die Eichung
  sprang dadurch um ein Vielfaches. Jetzt zählt jeder DME-Wert nur einmal, nur zusammen mit einer
  gleichzeitigen Zählermessung bei gleichmäßigem Durchfluss, mit Ausreißer-Filter. Die gelernte
  Eichung bleibt über Neustarts erhalten.
- Ein ungeeichter Zähler wird nie mehr angezeigt (stattdessen der Bordcomputer-Durchschnitt).
- Unter 10 km/h zeigt die Verbrauchsseite l/h statt l/100 km (Kriechen ergab sonst 30–60 l/100 km).
- Log: alle 20 s bei laufendem Motor eine Zeile `fuel:` (Quelle, Eichung, DME-Wert, Anzeige).

## LiveCockpit 0.1.55

- **Check-Control „Erhöhter Energieverbrauch während der Standzeit durch einen Fehler beim Herunterfahren
  der Fahrzeugelektronik“:** LiveCockpit fragte Steuergeräte (Motor, Getriebe, Hochvolt, DSC) per Diagnose
  ab, bis das Auto abgeschlossen war, also auch beim Aussteigen, während das Auto herunterfährt, und bei
  Zündung aus mit Radio an (WOHNEN). Jetzt nur noch bei Zündung an oder Fahrbereitschaft; ohne
  Fahrzeugzustand nur, solange der Motor dreht oder das Auto rollt.

## LiveCockpit 0.1.54

- **„Karten im Kombiinstrument“ hing auf Version 0.17.0:** Diese ältere Version (aus
  robertnisipeanu/idrive-apps) wurde ohne die Datei `cinemo_view_locate.js` ausgeliefert, deshalb
  ließ sie sich im Store weder aktualisieren noch entfernen („Cannot find module“). Der
  FullView-Begleiter (cockpit-fullview 1.2.3) legt die fehlende Datei beim Installieren nach; danach
  im Store „Erneut versuchen“.

## LiveCockpit 0.1.53

- **Android Auto im Großbild:** Die ETA-Pille sitzt ein Stück tiefer (Fläche 592x384 statt 592x352,
  32 px), bleibt aber im sichtbaren Bereich; der Abbiegehinweis bleibt, wo er war (waze-on-cluster 2.9.13).
  Wirkt nach dem Update mit dem nächsten Head-Unit-Neustart.

## LiveCockpit 0.1.52

- **Ampel über der Karte:** Die Ampel, die die Frontkamera erkennt, wird jetzt wie im Kombi über der
  Geschwindigkeit angezeigt (rot, gelb, grün), statt unter der Karte zu verschwinden. Test-Version: die
  Zuordnung der Farben ist aus Fahrt-Logs abgeleitet und wird am Test-Auto bestätigt.

## LiveCockpit 0.1.51

- **Android Auto im Großbild:** Die Fläche, in die das Handy Abbiegehinweis und ETA-Pille legt, ist unten
  80 px kürzer (592x352 statt 592x432, oberer Rand gleich). Damit sitzt z. B. die Waze-Pille im sichtbaren
  Bereich statt unter dem Kombirand; der Abbiegehinweis bleibt, wo er war (waze-on-cluster 2.9.12).
  Wirkt nach dem Update mit dem nächsten Head-Unit-Neustart.

## LiveCockpit 0.1.46

Sammelupdate seit 0.1.35:

- **Fahrerassistenz-Symbole über der FullView-Karte:** ACC (Abstandstempomat) und das Lenkrad des
  Driving Assistant werden wie im Kombi angezeigt, grau wenn bereit, grün wenn aktiv, beim Übertreten
  weiß, gelb/rot bei Lenkrad-Warnungen. Dazu die Spurwechsel-Pfeile. Die Symbole folgen dem Fahrmodus
  (in ECO PRO über der Tachoskala).
- **Tempo und P/N/D in der Kombi-Schrift.**
- **Ohne verbundenes Handy** wird das ganze Layout ausgeblendet (keine leere Karte).
- **M-Logo-Aussparung** wieder korrekt (cluster-render 2.9.19).
- Schalter, um die Kartenanzeige im Kombi abzuschalten; doppelte Tempoanzeige behoben; schnellerer
  erster Frame.
- **„Logs senden“** schickt jetzt auch die Assistenz-Signale mit (hilft bei der Ampel-Anzeige, die noch
  folgt).

## LiveCockpit 0.1.19

- **Alle BMW-Fonts des Autos werden gespiegelt (FullView-Companion 1.2.1).** Bisher wurden nur
  `BMWTARG.ttf` (Regular) + `BMWTALG.ttf` (Light) nach `/var/opt/cluster-render/fonts` kopiert. Jetzt
  spiegelt die Companion **jede** TrueType/OpenType-Datei aus `/mnt/dataro/dataro2/hmi/common/font/`
  – damit hat die native cluster-render-Textschicht genau die BMW-Faces, die sie für Tempo, Gang,
  Reichweite und die Erlebniswahlschalter-Labels referenziert, egal wie sie auf dem Fahrzeug heißen.
  Vollständig reversibel (deactivate entfernt die Kopien wieder).

## LiveCockpit 0.1.18

- **Performance: deutlich weniger CPU-Last / weniger Ruckeln.** Der Renderer las bei **jedem** Frame
  die cluster-render-Slot-Konfiguration frisch von der Disk (zwei Dateien parsen) – bei laufender
  Spur-Animation bis zu 20×/Sekunde. Diese Konfiguration ändert sich zur Laufzeit praktisch nie, wird
  jetzt gecacht (Refresh max. alle 2 s). Spürt man als flüssigere Wiedergabe (Musik ruckelt weniger)
  und schnelleres Nachziehen der Maske hinter die Rundinstrumente nach dem Start.
- **Abbiegehinweis rückt automatisch ein kleines Stück nach links.** Der Default für den CarPlay-
  Abbiegehinweis-X-Versatz ist jetzt −20 px (≈ 0,3 cm), damit er nicht mittig unter dem M-Logo klebt.
  Fein justierbar unter „Anzeigen verschieben" → „Abbiegehinweis & ETA (CarPlay)" (jetzt mit
  −30/−10/+10-Zwischenschritten). Wer ihn mittig lassen will, stellt einfach wieder 0 ein.

## LiveCockpit 0.1.17

- **Abbiegehinweis von CarPlay (Apple/Google/Waze) frei verschiebbar:** Unter „Anzeigen verschieben"
  gibt es jetzt das Ziel „Abbiegehinweis & ETA (CarPlay)". Es verschiebt die CarPlay-Safe-Area frei in
  X/Y, sodass der Abbiegehinweis (und die ETA-Pille) z. B. nach links rücken – praktisch, wenn das
  M-Logo mittig im Weg ist. Hinweis: Jede Änderung startet CarPlay einmal neu (einige Sekunden
  entprellt), weil die Fläche neu ausgehandelt wird.

## LiveCockpit 0.1.16

- **Schwedisch als neue Anzeigesprache:** Alle Menü- und Tacho-Texte gibt es jetzt auch auf Schwedisch
  (`locales/sv.json`, komplette Übersetzung). Wählbar unter Allgemein → Sprache → „Swedish"/„Svenska",
  und „Auto" erkennt ein schwedisches Fahrzeug jetzt korrekt (statt auf Englisch zu fallen).

## LiveCockpit 0.1.15

- **M-Logo oben in der Mitte wieder sichtbar:** Die FullView-Karte deckte das originale M-Logo zwischen
  den Rundinstrumenten ab. Die obere Maskenkante hat jetzt mittig (um x=960) eine kleine Aussparung, in der
  das Original durchkommt (erste, am Auto noch feinzujustierende Fassung – Höhe/Breite der Aussparung in
  `native/fullview-patch.js`, `topY`-Zeile). Bringt cluster-render 2.9.10 mit.
- **„Anzeigen verschieben": Eintrag klarer benannt** – aus „Digitale Geschwindigkeit" wird „Digitale
  Geschwindigkeit (Zahl + Strich)". Er verschiebt wie bisher die komplette Tempoanzeige samt zweigeteiltem
  Strich und Einheit zusammen.

## LiveCockpit 0.1.14

- **Media-Widget wird endlich wieder sauber allein angezeigt:** Es erschien nie für sich, sondern
  immer über die Effizienz-Karte gelegt. Ursache war der schnelle Zeichen-Cache der Media-Karte, der
  beim Zurückwechseln nur Titel- und Fortschrittsstreifen auffrischte und den Rest der zuvor
  gezeichneten Effizienz-Karte stehen ließ. Der Cache wird jetzt verworfen, sobald eine andere Seite
  gezeichnet wurde, sodass Media komplett neu und sauber aufgebaut wird.

## LiveCockpit 0.1.13

- **Rechte Karten (Reichweite, Effizienz) wieder höher:** Sie saßen seit 0.1.10 deutlich zu tief
  (an der Stock-Reichweitenkarte ausgerichtet). Jetzt nur noch dezent unter der ursprünglichen
  Position, mit etwas Luft unter der Ankunftszeile.
- **Media-Widget überlappt nicht mehr die Reichweiten-Karte beim Umschalten:** Beim Wechsel mit dem
  Bordcomputer-Knopf blieb der Media-Inhalt gelegentlich kurz über der Trip/Reichweiten-Karte stehen,
  weil der schnelle Media-Pfad noch in die rechte Ebene zeichnete. Er stoppt jetzt sofort, sobald eine
  andere Seite aktiv ist.

## LiveCockpit 0.1.12

- **Position von Abbiegehinweis und Pille aus Apple Maps / Google Maps im Menü wählbar**
  (Kombi → Karte & Navigation): Links, Rechts oder Mitte (schmal: ohne ETA-Pille), dazu in vier Stufen
  höher oder tiefer. Nach einer Änderung verbindet sich CarPlay einmal neu; manchmal muss die Navigation
  danach neu gestartet werden. Kommt mit waze-on-cluster 2.9.11 und „Karten im Kombi“ 2.9.11.
- **Logs an Entwickler senden** (Diagnose): sammelt die Logs von LiveCockpit, waze-on-cluster, cluster-render,
  CarPlay und „Karten im Kombi“, schwärzt VIN, Standorte und Adressen, verschlüsselt alles im Auto und lädt es
  hoch. Das Kombi zeigt danach eine Upload-ID.
- **Einfachere Installation:** Wer „Karten im Kombi“ schon hat, muss keine App mehr deinstallieren. Es reicht,
  die Quelle „idrive-apps“ zu entfernen; LiveCockpit übernimmt Kartenwerkzeuge und „Karten im Kombi“ an Ort und
  Stelle. Laufen sie noch aus einer fremden Quelle, sagt die Statuszeile, was zu tun ist.
- **Menü aufgeräumt:** Die rechten Karten haben ein eigenes Untermenü, der eigene Abbiegehinweis und die
  eigene ETA-Kapsel (nur Cockpit-Stil) ebenfalls. Die Vorschau der Warnungen liegt jetzt unter Diagnose.

## LiveCockpit 0.1.11

- Kombi-Decoder als waze-on-cluster 2.9.10 und „Karten im Kombi“ 0.6.20: Die versehentlich veröffentlichte
  0.1.9 hatte die Nummern 2.9.9/0.6.19 schon belegt, daher hätte der Store die Korrekturen nicht installiert.

## LiveCockpit 0.1.10

- **CarPlay-Karte im Kombi ohne Verzögerung.** Bisher hat das Kombi jedes Bild vom iPhone erst angezeigt,
  wenn schon das nächste ankam. Bei ruhiger Karte schickt das iPhone nur wenige Bilder, die Anzeige hing
  dann bis zu 1,3 Sekunden hinterher und lief wie eine Diashow. Jetzt kommt jedes Bild sofort, sobald es
  vollständig ist.
- **Reichweiten- und Verbrauchskarte rechts sitzen tiefer**, auf der Höhe der BMW-Originalkarte.
- **Apple Maps und Google Maps zeigen Abbiegehinweis und Pille.** CarPlay bekommt einen neuen Bereich
  gemeldet (800×430 ab 416,138). Beide Apps blenden ihre Hinweise in einem schmaleren Bereich aus; in
  diesem breiten Bereich setzen sie sie an dessen linken Rand, also etwas links von der Mitte. Kommt mit
  waze-on-cluster 2.9.10 und „Karten im Kombi“ 0.6.20.
- **Keine Ankunftszeile mehr in der Reichweiten-Karte.**
- **„Ø ab Start“ und „Ø ab Tanken“ zeigen jetzt verschiedene Werte.** Das Auto liefert der App nur den im
  iDrive unter Fahrdaten gewählten Bordcomputer. LiveCockpit rechnet beide Werte jetzt selbst; „ab
  Tanken“ wird gespeichert und setzt sich beim Tanken (Reichweite springt um 40 km oder mehr) zurück.
- **BMW-Schrift und Kartenskalierung bleiben erhalten**, wenn cluster-render oder waze-on-cluster neu
  installiert werden (etwa beim Umstieg von einer anderen Quelle): FullView richtet sie beim nächsten
  Start selbst wieder ein.

## LiveCockpit 0.1.8

- **Apples Abbiegekarte und ETA-Pille in der Mitte.** In der großen Karte saßen beide ganz links am
  Rand und die Abbiegekarte teils unter der oberen Abdeckung. CarPlay bekommt jetzt einen schmalen,
  mittigen Bereich für seine Hinweise gemeldet (400×460 ab 616,140 statt 840×570 ab 396,40): oben
  mittig die Abbiegekarte, unten mittig die Pille. Kommt mit waze-on-cluster 2.9.8 und „Karten im
  Kombi“ 0.6.18; wirksam nach dem nächsten Start der Head Unit.

## LiveCockpit 0.1.7

- **LiveCockpit bleibt während Telefonaten sichtbar.** Bisher wurde die ganze Anzeige für die Dauer
  eines Anrufs ausgeblendet, damit BMWs Anrufkarte erscheint. Neue Einstellung unter Kombi →
  „Während Telefonaten“: „LiveCockpit bleibt sichtbar“ (Standard) oder „BMW-Anrufanzeige zeigen“.

## LiveCockpit 0.1.6

- **Abbiegehinweise und Ankunftszeit von Apple Maps zurück:** die große Karte im Kombi zeigt wieder
  Apples eigene Abbiegekarte und ETA-Pille, wie die kleine CarPlay-Karte ab Werk. Bisher hat
  LiveCockpit beides ausgeblendet. Kommt mit waze-on-cluster 2.9.7; wirksam nach dem nächsten Start
  der Head Unit. Wer nur die Karte will: Datei /var/opt/waze-on-cluster/livecockpit-map-only anlegen.

## LiveCockpit 0.1.5

- **Geschwindigkeit neu vermessen** an einem Foto, auf dem Original und LiveCockpit gleichzeitig zu
  sehen sind: Ziffern, „km/h“ und die Linie mit Kerbe sitzen jetzt auf den Positionen und in den
  Größen des BMW-Kombis (Abweichung im Foto 1–2 Pixel).
- **Tacho-Vorhalt standardmäßig +1:** gilt für Neuinstallationen und für alle, die die Einstellung nie
  geändert haben. Neue Wahl „Echte Geschwindigkeit (+0)“.
- **Verbrauchsanzeige ruhig wie bei BMW:** der aktuelle Verbrauch wird über jeweils eine Sekunde
  gemittelt und einmal pro Sekunde aktualisiert, statt bei jedem Messwert zu springen.
- **Flüssiger:** die Laufschrift bei langen Titeln zeichnet nur noch die Titelzeile neu (Cover,
  Hintergrund und Balken werden zwischengespeichert). Etwa 75 % weniger Rechenlast auf der Medienkarte
  und weniger Konkurrenz mit der Musikwiedergabe.
- **Reichweite- und Effizienz-Karte wie BMW:** Zahlen im kräftigen Schnitt, Beschriftungen und
  Einheiten normal; Trennlinie mit schräger Kerbe wie im Original.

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
- **Menü übersichtlicher:** Kombi → Karte & Navigation, Geschwindigkeitsanzeige,
  Widgets rechts, Zusatzanzeigen, Positionen.

## LiveCockpit 0.1.1 (erster Test im Auto)

- **Kombi-Stil „BMW-Original“** (neu, Standard): Trip-Karte wie die BMW-Bordcomputer-Karte
  (Reichweite, Strecke, Ø-Verbrauch, Ø-Geschwindigkeit in weißer BMW-Schrift), Ankunftszeile ohne
  Rahmen und Farbe.
- **Deutsch als Standard** auch für Kombi-Anzeigen und Menüzeilen: Das iDrive meldet der App seine
  Sprache nicht, deshalb fiel „auto“ bisher auf Englisch zurück.
- **BMW-Schrift:** LiveCockpit FullView 1.2.0 gibt LiveCockpit Lesezugriff auf die Original-Schrift
  des Autos (statt Ersatzschrift Ubuntu).
- **Fahrzeugfreigabe online:** Abruf der Freigabeliste funktioniert jetzt im Auto (Node 8, DNS über
  den Uplink von mgu-uplink).

## LiveCockpit 0.1.0 (Teststand, noch nicht im Auto geprüft)

- Eigene App `livecockpit` (Titel „LiveCockpit“).
- Deutsche Oberfläche (Menü und Anzeigen); in deutschen Fahrzeugen automatisch Deutsch.
- Reduzierte Standardwerte: große Karte, Geschwindigkeit wie BMW-Tacho, Trip-Karte, Ankunftszeit.
- Fahrzeugfreigabe: LiveCockpit zeichnet nur auf Autos, deren Freigabecode auf der signierten
  Online-Liste steht (Actions → „Fahrzeug freigeben / sperren“).

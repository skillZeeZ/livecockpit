'use strict';
/*
 * bench/idrive_maps.js - the rows of "Karten im Kombiinstrument" (Robert Nisipeanu's Maps on cluster,
 * robertn_waze_cluster 0.11.4, GPL-3.0) as iDrive 7 shows them: order, German wording (locales/de.json),
 * preview pictures and captions (src/previews.js) and hints for greyed rows. State: maps_emulator.js.
 * Left out: "Aus der Karten-App (CarPlay)" (needs CarPlay's 1088x480 layout, FullView is 1632x720) and rows
 * that only show in rare states (unreadable driver profile, pending layouts, CarPlay's WLAN band).
 */
(function () {
    const SHOW_ON = {
        cluster: ['Kombi', 'cluster', 'Für die Karte hinter dem Lenkrad im Kombi die zentrale Anzeige auf Kartenansicht stellen.'],
        hud: ['HUD (experimentell)', 'hud', 'Die Karte erscheint nur auf der Frontscheibe. Größe und Position lassen sich unten einstellen.'],
        both: ['Kombi und HUD (experimentell)', 'both', 'Die Karte erscheint auf beiden Anzeigen. Die HUD-Einstellungen gelten nur für die Frontscheibe.'],
        off: ['Aus', 'off', 'Beide Anzeigen zeigen BMW-Inhalte. Die Handykarte lässt sich ohne neuen Patch wieder einschalten.'],
    };
    const CARD = {
        off: ['Aus', 'card-off', 'Die Abbiegekarte der App ausblenden. Hinweise vom Handy können weiterhin erscheinen.'],
        bottom: ['Unter dem Pfeil', 'card-bottom', 'Eine Zeile unter dem Positionspfeil lässt den Blick auf die Strecke davor frei.'],
        top: ['Oben', 'card-top', 'Zwei Zeilen am oberen Kartenrand zeigen die nächste Abbiegung und die Reisedaten.'],
    };
    const COLOURS = {
        auto: ['Automatisch', 'auto', 'Die Karte wechselt mit dem Tag- und Nachtmodus des Fahrzeugs zwischen hell und dunkel.'],
        day: ['Hell', 'day', 'Die Karte im Kombi behält auch nachts einen hellen Hintergrund.'],
        night: ['Dunkel', 'night', 'Die Karte im Kombi behält auch bei Tageslicht einen dunklen Hintergrund.'],
    };
    const STATUS = { patched: 'Gepatcht', 'patched-after-restart': 'Nach Neustart gepatcht', 'removed-after-restart': 'Nach Neustart entfernt', removed: 'Entfernt' };
    const HINT = {
        hud: 'Zum Anpassen der Karte auf der Frontscheibe unter „Anzeigen auf“ eine Option mit HUD wählen.',
        cluster: 'Für diese Einstellung unter „Anzeigen auf“ eine Option mit Kombi wählen.',
        example: 'Vor der Vorschau unter „Abbiegekarte“ eine Position wählen.',
        carplay: 'Diese Einstellungen erfordern einen kompatiblen CarPlay-Patch. Den CarPlay-Status oben prüfen.',
        aa: 'Unter Android Auto zuerst „Patchen“ wählen. Dann lassen sich Zoom und Abbiegekarte einstellen.',
    };
    const MOVE = 'Jeder Druck verschiebt die Karte um 10 Pixel. „Mitte“ setzt beide Richtungen zurück.';

    function position(m) {
        const x = Math.round(m.hudX), y = Math.round(m.hudY), p = [];
        if (x) p.push(Math.abs(x) + (x > 0 ? ' px rechts' : ' px links'));
        if (y) p.push(Math.abs(y) + (y > 0 ? ' px unten' : ' px oben'));
        return 'Position: ' + (p.length ? p.join(', ') : 'Mitte');
    }

    /** ctx: { set(key, value), cmd(message), phoneOn, guiding, openLogs() }; without its patch a phone reports nothing: "—", no tick */
    function main(m, ctx) {
        const c = m.can, onCluster = m.showOn === 'cluster' || m.showOn === 'both', onHud = m.showOn === 'hud' || m.showOn === 'both';
        const phone = ctx.phoneOn && m.cpRunning;
        const drop = (id, label, key, texts, off, hint) => ({
            id, kind: 'drop', label, off,
            options: m.choices[key].map((k) => ({ label: texts[k][0], img: texts[k][1], help: hint || texts[k][2] })),
            sel: off && hint === HINT.carplay ? -1 : m.choices[key].indexOf(m[key]), img: texts[m[key]][1], help: hint || texts[m[key]][2], pick: (i) => ctx.set(key, m.choices[key][i]),
        });
        const range = (key, r, now, label, more) => Object.assign({
            id: key, kind: 'slider', n: Math.round((r.max - r.min) / r.step) + 1, i: Math.round((now - r.min) / r.step),
            label, set: (i) => ctx.set(key, r.min + i * r.step),
        }, more);
        const check = (id, label, key, img, help, off, unknown) => ({ id, kind: 'check', label, on: !!m[key] && !unknown, off, img, help, act: () => ctx.set(key, !m[key]) });
        const button = (id, label, msg, img, help, off) => ({ id, kind: 'button', label, off, img, help, act: () => ctx.cmd(msg) });
        const move = (dir, label) => button('hud-' + dir, label, { cmd: 'hud-move', dir }, 'hud-' + dir, onHud ? MOVE : HINT.hud, !c[dir]);
        const restart = ' (nach Neustart)';

        const rows = [
            { id: 'h1', kind: 'head', label: 'Allgemein' },
            drop('showOn', 'Anzeigen auf', 'showOn', SHOW_ON),
            check('ownSettings', 'Eigene Einstellungen für diesen Fahrer', 'ownSettings', 'profile', 'Die Anzeige und die Einstellungen der HUD-Karte für dieses Fahrerprofil getrennt speichern.'),
            { id: 'map', kind: 'info', label: 'Karte im Kombi: ' + (!onCluster || !(m.cpRunning || m.aaRunning) ? 'Aus' : phone ? 'Zeigt Karte' : 'Warten auf Telefon') },
            check('guide', 'BMW-Abbiegehinweis ausblenden', 'hideBmwTurn', 'turn-box', onCluster ? 'BMW-Abbiegehinweise bei sichtbarer Handykarte ausblenden. Die Abbiegekarte der App bleibt verfügbar.' : HINT.cluster, !c.hideBmwTurn),
            drop('turnCard', 'Abbiegekarte', 'turnCard', CARD, !c.turnCard, onCluster ? '' : HINT.cluster),
        ];
        if (m.turnCard !== 'off') {
            rows.push(range('cardSize', m.choices.cardSize, m.cardSize, (v) => 'Größe: ' + v + ' %', {
                off: !c.cardSize, img: 'card-top', help: onCluster ? 'Größe unserer Abbiegekarte ändern. Ohne aktive Fahrhinweise erscheint für 10 Sekunden ein Beispiel.' : HINT.cluster,
                set: (i) => { const p = ctx.set('cardSize', m.choices.cardSize.min + i * m.choices.cardSize.step); return ctx.guiding ? p : p.then(() => ctx.cmd({ cmd: 'example' })); },
            }));
        }
        rows.push(
            button('example', 'Beispiel anzeigen', { cmd: 'example' }, 'example', !onCluster ? HINT.cluster : m.turnCard === 'off' ? HINT.example : 'Eine Beispielabbiegung im Kombi zeigt 10 Sekunden lang die Position der Karte.', !c.example),
            { id: 'logs', kind: 'button', label: 'Protokolle', img: 'logs', help: 'Bei Kartenproblemen einen Bericht speichern und auf das Handy herunterladen.', act: ctx.openLogs },
            { id: 's1', kind: 'secsep' },
            { id: 'h2', kind: 'head', label: 'Head-Up-Display' },
            { id: 'hud', kind: 'info', label: 'Karte im HUD: ' + (!onHud || !(m.cpRunning || m.aaRunning) ? 'Aus' : phone ? 'Wird angezeigt' : 'Warten auf Telefon') },
            check('hudKeep', 'Karte im HUD vor BMW-Pop-ups behalten', 'hudKeep', 'hud-keep', onHud ? 'Ausgeschaltet lassen, damit Anrufe, Listen und Warnungen auf der Frontscheibe Platz haben.' : HINT.hud, !c.hudKeep),
            range('hudSize', m.choices.hudSize, m.hudSize || 55, (v, moved) => 'Größe: ' + (m.hudSize || moved ? v + ' %' : 'Standard'), {
                off: !c.hudSize, img: 'hud-size', help: onHud ? 'Die Kartenbreite lässt sich sofort auf 30 bis 85 % der HUD-Breite einstellen.' : HINT.hud,
            }),
            { id: 'hudPos', kind: 'info', label: position(m) },
            move('left', 'Nach links'), move('right', 'Nach rechts'), move('up', 'Nach oben'), move('down', 'Nach unten'),
            button('hud-centre', 'Mitte', { cmd: 'hud-move', dir: 'centre' }, 'hud-centre', onHud ? 'Die Karte in die Mitte des HUD zurücksetzen. Die Größe bleibt gleich.' : HINT.hud, !c.centre),
            { id: 's2', kind: 'secsep' },
            { id: 'h3', kind: 'head', label: 'CarPlay' },
            { id: 'cp', kind: 'info', high: true, label: 'Status: ' + (STATUS[m.cp] || m.cp) },
            button('cpPatch', 'Patchen', { cmd: 'patch', phone: 'cp' }, 'phone-patch', 'Die CarPlay-Karte wiederherstellen oder aktualisieren. Bei Aufforderung iDrive neu starten.', !c.patchCp),
            button('cpUnpatch', 'Patch entfernen', { cmd: 'unpatch', phone: 'cp' }, 'phone-unpatch', 'Die CarPlay-Karte bleibt auch nach Updates aus, bis Sie wieder „Patchen“ wählen.', !c.unpatchCp),
            drop('colours', 'Kartenfarben im Kombi', 'colours', COLOURS, !c.colours, c.colours ? '' : HINT.carplay),
            check('sameView', 'Apple Maps auf beiden Displays gleich' + (m.sameViewPending ? ' (ab nächster Verbindung)' : ''), 'sameView', 'same-view', c.sameView ? 'Apple Karten wie im Zentraldisplay anzeigen. Dazu das iPhone erneut verbinden.' : HINT.carplay, !c.sameView, !c.sameView),
            { id: 's3', kind: 'secsep' },
            { id: 'h4', kind: 'head', label: 'Android Auto' },
            { id: 'aa', kind: 'info', high: true, label: 'Status: ' + (STATUS[m.aa] || m.aa) },
            button('aaPatch', 'Patchen', { cmd: 'patch', phone: 'aa' }, 'phone-patch', 'Die Android Auto-Karte aktivieren. Vor dem iDrive-Neustart Zoom und Abbiegekarte einstellen.', !c.patchAa),
            button('aaUnpatch', 'Patch entfernen', { cmd: 'unpatch', phone: 'aa' }, 'phone-unpatch', 'Die Android Auto-Karte bleibt auch nach Updates aus, bis Sie wieder „Patchen“ wählen.', !c.unpatchAa),
            range('aaDpi', m.choices.aaDpi, m.aaDpi, (v, moved) => (c.aaDpi ? 'Zoom: ' + v + ' dpi' + (m.aaDpiPending || moved ? restart : '') : 'Zoom: —'), {
                off: !c.aaDpi, img: 'zoom', help: c.aaDpi ? 'Links mehr Karte, rechts größere Schrift. Die Änderung gilt nach dem Neustart von iDrive.' : HINT.aa,
            }),
            check('aaHideCard', 'Abbiegekarte des Telefons ausblenden' + (m.aaHideCardPending ? restart : ''), 'aaHideCard', 'phone-card', c.aaHideCard ? 'Die Karte mit den Hinweisen von Google Maps nach dem Neustart ausblenden, um Dopplungen zu vermeiden.' : HINT.aa, !c.aaHideCard, !c.aaHideCard)
        );
        if (m.restartPending) rows.push(button('restart', 'Headunit neu starten', { cmd: 'restart' }, 'restart', 'Alle ausstehenden Änderungen anwenden. Beim iDrive-Neustart wird die Handyverbindung getrennt.'));
        return { title: 'Karten im Kombiinstrument', items: rows };
    }

    const two = (n) => String(n).padStart(2, '0');
    function logs(m, ctx) {
        const hotspot = 'WLAN-Hotspot im Fahrzeug einschalten und das Handy verbinden, um die Protokolle herunterzuladen.';
        const rows = [
            { id: 'capture', kind: 'button', label: m.capture ? 'Aufzeichnung stoppen' : 'Aufzeichnung starten', img: 'logs', act: () => ctx.cmd({ cmd: 'capture' }),
              help: m.capture ? 'Jetzt stoppen oder 5 Minuten warten. Die Aufzeichnung mit den Protokollen speichern.' : 'Aufzeichnung starten, Handy neu verbinden und das Problem nachstellen. Dann „Protokolle speichern“.' },
            { id: 'captureState', kind: 'info', label: 'Aufzeichnung: ' + (m.capture ? 'Ein' : 'Aus') },
            { id: 'save', kind: 'button', label: 'Protokolle speichern', img: 'logs', act: () => ctx.cmd({ cmd: 'save-logs' }), help: 'Kartenprotokolle und aktuelle iDrive-Meldungen in einer Datei für den Fehlerbericht speichern.' },
            { id: 'saved', kind: 'info', label: 'Gespeicherte Protokolle: ' + (m.logs.length || 'Keine') },
            { id: 'url', kind: 'text', high: true, label: 'Adresse: Wi-Fi-Hotspot aus', img: 'logs', help: hotspot },
        ];
        m.logs.forEach((l, i) => {
            const d = new Date(l.t);
            rows.push({ id: 'log' + i, kind: 'text', img: 'logs', help: hotspot, label: d.getUTCFullYear() + '-' + two(d.getUTCMonth() + 1) + '-' + two(d.getUTCDate()) + ' ' + two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + ':' + two(d.getUTCSeconds()) + ' UTC · ' + l.kb + ' KB' });
        });
        return { title: 'Protokolle', items: rows };
    }

    window.IDMaps = { main, logs };
}());

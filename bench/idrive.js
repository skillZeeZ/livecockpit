'use strict';
/*
 * bench/idrive.js - the emulator's central display (CID, 1920x720), operated like iDrive 7:
 * main menu (MEDIA, COM, NAV, CAR, APPS) -> section list -> "Installierte Apps" -> an app's pages.
 * LiveCockpit's pages are its real RHMI description (rhmiData/uiDescription + the de_DE strings) with
 * everything the running app writes into its components; "Karten im Kombiinstrument" is the emulated page
 * (rows in idrive_maps.js, state in maps_emulator.js). The look (sizes, colours, icons) is in idrive_look.js.
 *
 * Controller: turn moves the focus, press selects, tilt left goes back, tilt right opens the next page,
 * tilt up opens the quick bar. Keyboard: up/down or the wheel turn, Enter presses, left/right tilt,
 * Backspace/Escape is BACK, H or Home is HOME, Page up is tilt up.
 */
(function () {
    const L = window.IDLook, { el, svg, T } = L;
    const V0 = 90, VH = 630;                       // a list's viewport: y90..719
    const GREY = '#ababb3', OFF = '#7d7d82', HEAD = '#e05409', ACCENT = '#ff5f00';
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json().catch(() => ({}))).catch(() => ({}));

    /* ---------------- state ---------------- */
    let host = null, root = null, hooks = {};
    let stack = [{ v: 'home' }];                   // the open pages, the last one is shown
    const focus = {};                              // page key -> id of the focused row
    const scroll = {};                             // page key -> scroll position of its list
    let popup = null;                              // wide pages: { id, rows, sel, focus, pick }
    let open = null;                               // split pages: the drop-down opened in the list, { id, focus }
    let edit = null;                               // the slider being changed, { id, i, done }
    let quick = null;                              // the quick bar, { focus }
    let screenOff = false;
    let entering = 0;                              // LiveCockpit was opened, its first page is on the way
    let rhmi = null, byName = {};                  // RHMI description; page name -> container
    let hmiState = { stack: [], comps: {} }, hmiText = '';
    let mapsState = null;
    let paneImg = null, paneSrc = '';

    const cur = () => stack[stack.length - 1];
    const phoneOn = () => (hooks.phoneOn ? hooks.phoneOn() : false);
    const guiding = () => phoneOn() && (hooks.guiding ? hooks.guiding() : true);
    const go = (page) => { popup = open = edit = quick = null; stack.push(page); render(); };
    const stub = (title) => () => go({ v: 'stub', title });
    const pageKey = () => { const c = cur(); return c.v + ':' + (c.v === 'lc' ? hmiState.stack[hmiState.stack.length - 1] || '' : c.id || c.title || ''); };

    /* ---------------- pages ---------------- */
    const SECTIONS = [
        { id: 'media', label: 'MEDIA', icon: 'media', items: [['Radio', 'radio'], ['Musiksammlung', 'disc'], ['Bluetooth', 'bt'], ['Einstellungen', 'gear']] },
        { id: 'com', label: 'COM', icon: 'com', items: [['Telefon', 'call'], ['Nachrichten', 'chat'], ['Mobile Geräte', 'phone', () => go({ v: 'devices' })], ['Einstellungen', 'gear']] },
        { id: 'nav', label: 'NAV', icon: 'nav', items: [['Karte', 'map', () => go({ v: 'navmap' })], ['Meine Ziele', 'dest'], ['Einstellungen', 'gear']] },
        { id: 'car', label: 'CAR', icon: 'car', items: [['Fahrinformationen', 'gauge'], ['Fahrzeugstatus', 'status'], ['Einstellungen', 'gear'], ['Fahrerprofile', 'person'], ['Betriebsanleitung', 'book']] },
        { id: 'apps', label: 'APPS', icon: 'apps', items: [['Installierte Apps', 'grid', () => go({ v: 'apps' })], ['Drive Recorder', 'cam'], ['Store', 'store']] },
    ];
    /* drawn here; only LiveCockpit's and Robert's own icons are pictures */
    const APPICON = {
        carplay: '<defs><linearGradient id="agp" x2="0" y2="1"><stop stop-color="#59d66b"/><stop offset="1" stop-color="#1fa53a"/></linearGradient></defs><rect x="-58" y="-58" width="116" height="116" rx="27" fill="url(#agp)"/><circle r="36" fill="none" stroke="#fff" stroke-width="9"/><path d="M-11 -19L20 0L-11 19Z" fill="#fff"/>',
        help: '<circle r="54" fill="#1f6fb8"/><path d="M-24 6V-2A24 24 0 0 1 24 -2V6M-24 2H-15V22H-24ZM15 2H24V22H15ZM20 22Q18 32 3 33" fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/>',
        weather: '<circle cx="-14" cy="-14" r="28" fill="#f8c52b"/><path d="M-32 40A20 20 0 0 1 -28 0A27 27 0 0 1 22 -6A23 23 0 0 1 34 40Z" fill="#e7ebf0"/>',
        calendar: '<rect x="-48" y="-46" width="96" height="96" rx="10" fill="#f2f3f5"/><path d="M-48 -20V-36Q-48 -46 -38 -46H38Q48 -46 48 -36V-20Z" fill="#d8402f"/><path d="M-28 0H-12M-4 0H12M20 0H32M-28 24H-12M-4 24H12" stroke="#6b7078" stroke-width="9"/>',
        news: '<rect x="-50" y="-40" width="92" height="86" rx="8" fill="#cfd6de"/><rect x="-40" y="-48" width="92" height="86" rx="8" fill="#f4f6f8"/><path d="M-28 -32H40" stroke="#2f6fb5" stroke-width="11"/><path d="M-28 -10H40M-28 6H40M-28 22H14" stroke="#8b939d" stroke-width="6"/>',
        recorder: '<rect x="-56" y="-34" width="80" height="68" rx="12" fill="#3b4048"/><path d="M28 -12L56 -30V30L28 12Z" fill="#3b4048"/><circle cx="-16" r="20" fill="#d4372a"/><circle cx="-16" r="9" fill="#fff"/>',
    };
    const APPS = () => [
        { id: 'livecockpit', label: 'LiveCockpit', img: '/icon/livecockpit.png', act: () => { entering = Date.now(); post('/hmi', { a: 'enter' }); go({ v: 'lc' }); } },
        { id: 'maps', label: 'Karten im Kombiinstrument', img: '/maps-previews/robertn_waze_cluster_icon.png', act: () => go({ v: 'maps' }) },
        { id: 'carplay', label: 'Apple CarPlay', icon: 'carplay', act: () => go({ v: phoneOn() ? 'carplay' : 'devices' }) },
        { id: 'assist', label: 'BMW Assistance', icon: 'help', act: stub('BMW Assistance') },
        { id: 'recorder', label: 'Drive Recorder', icon: 'recorder', act: stub('Drive Recorder') },
        { id: 'weather', label: 'Wetter', icon: 'weather', act: stub('Wetter') },
        { id: 'calendar', label: 'Kalender', icon: 'calendar', act: stub('Kalender') },
        { id: 'news', label: 'Nachrichten', icon: 'news', act: stub('Nachrichten') },
    ];
    const QUICK = [
        ['Hauptmenü anpassen', 'layout'], ['Letzte Ziele', 'dest'], ['Letzte Anrufe', 'call'], ['Benachrichtigungen', 'chat'], ['Hilfe', 'book'],
        ['Bildschirm aus', 'off', () => { quick = null; screenOff = true; render(); }],
    ];

    function str(v) {
        if (!v) return '';
        if (v.type === 'StringId') return (rhmi && rhmi.strings[v.value]) || '';
        return String(v.value === undefined ? '' : v.value);
    }
    function lcPage() {
        const top = hmiState.stack[hmiState.stack.length - 1], c = top && byName[top];
        if (!c) return { title: 'LiveCockpit', items: [{ id: 'wait', kind: 'info', label: rhmi ? 'Startet…' : 'RHMI wird geladen…' }] };
        let title = '';
        const items = [];
        Object.keys(c.components || {}).sort((a, b) => a - b).map((k) => c.components[k]).forEach((x) => {
            const o = hmiState.comps[x.name] || {};
            if (x.type === 'title') { title = o.text || str(x.rows && x.rows[0] && x.rows[0].Text); return; }
            const visible = o.visible !== undefined ? o.visible : !(x.properties && x.properties.Visible && x.properties.Visible.value === 0);
            if (!visible) return;
            const off = o.enabled === false, r0 = (x.rows && x.rows[0]) || {}, cell = (o.cells && o.cells[0]) || {};
            const click = (row) => post('/hmi', { a: 'click', id: x.name, row });
            if (x.type === 'checkBox') {
                items.push({ id: x.name, kind: 'check', label: o.text || str(r0.Text), on: !!o.checked, off, act: () => click() });
            } else if (x.type === 'dropDownMenu') {
                const sel = o.selected !== undefined ? o.selected : ((x.cells && x.cells.SelectedItem && x.cells.SelectedItem.value) || 0);
                items.push({ id: x.name, kind: 'drop', label: cell.HeaderText || str(x.cells && x.cells.HeaderText), off, sel, pick: (i) => click(i),
                    options: (x.rows || []).map((r) => ({ label: str(r.ItemText) })) });
            } else if (x.type === 'button' && r0.Text1stRow !== undefined) {
                items.push({ id: x.name, kind: 'two', off, act: () => click(), label: cell.Text1stRow !== undefined ? cell.Text1stRow : (o.text || str(r0.Text1stRow)),
                    sub: cell.Text2ndRow !== undefined ? cell.Text2ndRow : str(r0.Text2ndRow) });
            } else if (x.type === 'button') {
                items.push({ id: x.name, kind: 'button', off, act: () => click(), label: o.text || str(r0.Text) });
            }
        });
        return { title: title || top, items };
    }
    const mapsCtx = {
        set: (key, value) => post('/maps', { cmd: 'set', key, value }),
        cmd: (o) => post('/maps', o),
        openLogs: () => go({ v: 'logs' }),
        get phoneOn() { return phoneOn(); },
        get guiding() { return guiding(); },
    };
    /** the page's rows; split: Robert's page type (list panel + preview) */
    function page() {
        const c = cur();
        if (c.v === 'lc') return lcPage();
        if (c.v === 'maps' || c.v === 'logs') {
            if (!mapsState) return { title: 'Karten im Kombiinstrument', split: true, items: [{ id: 'wait', kind: 'info', label: 'Wird geladen…' }] };
            return Object.assign({ split: true }, c.v === 'maps' ? window.IDMaps.main(mapsState, mapsCtx) : window.IDMaps.logs(mapsState, mapsCtx));
        }
        if (c.v === 'devices') {
            return { title: 'Mobile Geräte', items: [
                { id: 'phone', kind: 'check', label: 'iPhone mit CarPlay verbinden', on: phoneOn(), act: () => { if (hooks.setPhone) hooks.setPhone(!phoneOn()); } },
                { id: 'state', kind: 'info', label: !phoneOn() ? 'Kein Telefon verbunden' : guiding() ? 'Verbunden, Zielführung läuft' : 'Verbunden, keine Zielführung' },
            ] };
        }
        return { title: c.title || '', items: [{ id: 'stub', kind: 'info', label: 'Im Emulator nicht nachgebildet.' }] };
    }
    const isList = () => ['lc', 'maps', 'logs', 'devices', 'stub'].includes(cur().v);
    /* greyed rows can be focused in the car as well; headings and status lines cannot */
    const focusable = (it) => !['info', 'head', 'secsep'].includes(it.kind);

    /** what the controller moves through on this page: [{ id, act }] */
    function targets() {
        const c = cur();
        if (c.v === 'home') return SECTIONS.map((s) => ({ id: s.id, act: () => go({ v: 'section', id: s.id }) }));
        if (c.v === 'section') return SECTIONS.find((s) => s.id === c.id).items.map(([label, , act]) => ({ id: label, act: act || stub(label) }));
        if (c.v === 'apps') return APPS();
        return isList() ? page().items.filter(focusable) : [];
    }
    function focused(list) {
        const k = pageKey(), t = list || targets();
        return t.find((x) => x.id === focus[k]) || t[0] || null;
    }

    /* ---------------- lists ---------------- */
    /** rows with their place in the content: { it, y, h, lines, sep } */
    function layout(items, split) {
        const rows = [];
        let y = 0, prev = null;
        const add = (it, h, lines, small) => {
            const quiet = (r) => r.kind === 'info' || r.kind === 'text';
            const sep = prev && prev.kind !== 'secsep' && it.kind !== 'secsep' && !(prev.kind === 'head' && quiet(it)) && !(split && quiet(prev) && quiet(it));
            rows.push({ it, y, h, lines, sep, small, underHead: !!prev && prev.kind === 'head' });
            y += h; prev = it;
        };
        items.forEach((it) => {
            if (it.kind === 'secsep') return add(it, 2, []);
            const info = it.kind === 'info' || it.kind === 'text';
            const text = it.kind === 'slider' ? sliderLabel(it) : it.label;
            const room = split ? (it.kind === 'check' ? 738 : 790) : it.kind === 'drop' ? 524 : it.kind === 'check' ? 1660 : 1730;
            const lines = split && it.kind !== 'drop' ? L.wrap(text, info ? 'info' : 'list', room, 3) : [L.fit(text, info ? 'info' : 'list', room)];
            // no capture shows a label too long for its place beside the value box; here it shrinks a little or takes two small lines
            if (it.kind === 'drop' && !split && lines[0] !== text) {
                const scale = room / L.width(text, 'list');
                return scale > 0.85 ? add(it, 104, [text], scale) : add(it, 104, L.wrap(text, 'small', room, 2), 1);
            }
            if (it.kind === 'slider') return add(it, 156, lines);
            if (it.kind === 'two') return add(it, 144, lines);
            if (it.kind === 'drop' && split) {
                const isOpen = open && open.id === it.id;
                add(it, isOpen ? 104 : 144, lines);
                if (isOpen) it.options.forEach((o, i) => add({ kind: 'opt', id: it.id + '#' + i, label: o.label, on: i === it.sel, i, of: it }, 104, [L.fit(o.label, 'list', 752)]));
                return undefined;
            }
            return add(it, 104 + (lines.length - 1) * (info ? 63 : 64), lines);
        });
        return { rows, height: y };
    }
    const sliderValue = (it) => (edit && edit.id === it.id ? edit.i : it.i);
    function sliderLabel(it) {
        const r = it.id === 'aaDpi' ? mapsState.choices.aaDpi : it.id === 'hudSize' ? mapsState.choices.hudSize : mapsState.choices.cardSize;
        const i = sliderValue(it);
        return it.label(r.min + i * r.step, i !== it.i);
    }

    /** one row's content at y (text, box, tick, slider); st: '' | 'focus' | 'dim' (a pop-up is open) */
    function rowContent(g, row, y, split, st) {
        const it = row.it, sh = split || st === 'focus' ? 'sh' : '';
        const main = it.off ? OFF : st === 'dim' ? GREY : '#fff';
        const text = (x, base, s, kind, color, cls) => g.appendChild(T(x, y + base, s, kind, { color, cls: cls === undefined ? sh : cls }));
        const all = (x, base, kind, color, pitch) => row.lines.forEach((l, n) => text(x, base + n * pitch, l, kind, color));
        if (it.kind === 'head') return all(138.7, 76, 'list', HEAD, 64);
        if (it.kind === 'info' || it.kind === 'text') return all(138.5, split && !it.high ? 65 : 53, 'info', GREY, 63);
        if (it.kind === 'check') {
            g.appendChild(L.checkbox(y, it.on, it.off ? 'off' : st));
            return all(201.5, 72, 'list', main, 64);
        }
        if (it.kind === 'opt') { g.appendChild(L.radio(y, it.on)); return all(192.5, 72, 'list', main, 64); }
        if (it.kind === 'slider') {
            all(132, 68, 'list', main, 64);
            g.appendChild(L.slider(y, it.n, sliderValue(it), !!(edit && edit.id === it.id && !edit.done)));
            return undefined;
        }
        if (it.kind === 'two') {
            all(138.5, 63, 'list', main, 64);
            return text(138.5, 120, L.fit(it.sub || '', 'info', 1700), 'info', it.off ? OFF : GREY);
        }
        if (it.kind === 'drop') {
            const val = (it.options[it.sel] || {}).label || '—';
            if (split) {
                const isOpen = open && open.id === it.id;
                all(138.5, 63, 'list', main, 64);
                if (!isOpen) text(138.5, 120, L.fit(val, 'info', 750), 'info', it.off ? OFF : st === 'focus' ? ACCENT : GREY);
                g.appendChild(L.triangle(y + (isOpen ? 58.5 : 124), isOpen ? '#fff' : it.off ? OFF : st === 'focus' ? '#ff6a00' : '#fff'));
                return undefined;
            }
            if (st === 'focus') { const s = el('div', 'boxsh'); s.style.top = (y + 87) + 'px'; g.appendChild(s); }
            const b = el('div', 'box' + (st === 'focus' ? ' on' : st === 'dim' || it.off ? ' dim' : ''));
            b.style.top = (y + 13) + 'px'; g.appendChild(b);
            if (row.small === 1) all(138.5, 45, 'small', main, 43);
            else g.appendChild(T(138.5, y + 72, row.lines[0], 'list', { color: main, cls: sh, scale: row.small }));
            return text(701.5, 72, L.fit(val, 'list', 1130), 'list', main);
        }
        return all(138.5, 72, 'list', main, 64);
    }

    function renderList(p) {
        const split = !!p.split, key = pageKey();
        const { rows, height } = layout(p.items, split);
        const f = open ? { id: open.id + '#' + open.focus } : focused();
        const frow = f && rows.find((r) => r.it.id === f.id);
        // scroll only as far as needed; the row after the focused one stays in sight
        const max = Math.max(0, height - VH);
        let top = Math.min(scroll[key] || 0, max);
        if (frow) {
            const first = rows.find((r) => focusable(r.it));
            if (frow === first) top = 0;
            top = Math.max(Math.min(top, frow.y - 104), frow.y + frow.h + 80 - VH);
            top = Math.max(0, Math.min(max, top));
        }
        scroll[key] = top;
        if (popup) { const r = rows.find((x) => x.it.id === popup.id); popup.place = r && popupPlace(V0 + r.y - top, popup.rows.length); if (popup.place) top += popup.place.shift; }

        const wrap = el('div', split ? 'split' : 'wide'); root.appendChild(wrap);
        if (split) wrap.appendChild(el('div', 'panel-bg'));
        const layer = (cls) => { const v = el('div', 'view ' + cls), s = el('div', 'scr'); v.style.top = (split ? 82 : V0) + 'px'; v.style.height = (split ? 638 : VH) + 'px'; v.appendChild(s); wrap.appendChild(v); return s; };
        const at = (r) => r.y - top + (split ? 8 : 0);
        const fade = split && top > 0;
        const back = layer(fade ? 'fadet front' : ''), list = layer(fade ? 'fadet' : 'fadeb'), front = layer(fade ? 'fadet front' : '');
        const dim = !!popup;
        rows.forEach((r, n) => {
            const y = at(r);
            if (y > VH + 80 || y + r.h < -80) return;
            const on = r === frow && !dim;
            if (r.it.kind === 'secsep') { const s = el('div', 'secsep'); s.style.top = y + 'px'; list.appendChild(s); return; }
            if (r.sep && !on && !dim) { const s = el('div', 'sep' + (n && rows[n - 1] === frow ? ' under' : '')); s.style.top = y + 'px'; list.appendChild(s); }
            if (on) back.appendChild(L.focusFrame(y, r.h, split, split && r.underHead));
            rowContent(on ? front : list, r, y, split, on ? 'focus' : dim ? 'dim' : '');
            if (focusable(r.it)) {
                const h = el('div', 'hit'); h.style.cssText = 'left:108px;width:' + (split ? 839 : 1789) + 'px;top:' + y + 'px;height:' + r.h + 'px';
                if (!split && r.lines[0] !== r.it.label && typeof r.it.label === 'string') h.title = r.it.label;
                h.onclick = (e) => tap(r, e);
                front.appendChild(h);
            }
        });
        if (height > VH) {
            const th = (split ? 430000 : VH * VH) / height, y0 = 82 + top * (VH + 2) / height;
            wrap.appendChild(L.scrollThumb(split ? 949 : 1899, 5, y0, Math.min(714, y0 + th), dim));
        }
        if (split) { wrap.appendChild(el('div', 'panel-shade')); renderPane(wrap, p, frow); }
        if (popup) renderPopup();
    }
    /** a click on a row: focus it, then press it */
    function tap(r, e) {
        if (r.it.kind === 'opt') { open.focus = r.it.i; press(); return; }
        const same = focus[pageKey()] === r.it.id;
        if (open) { const was = open.id; open = null; if (was === r.it.id) { render(); return; } }
        if (edit && edit.id !== r.it.id) edit = null;
        focus[pageKey()] = r.it.id;
        if (r.it.kind === 'slider') {
            if (r.it.off) { render(); return; }
            const box = root.getBoundingClientRect(), x = (e.clientX - box.left) / box.width * L.W;
            const own = e.currentTarget.getBoundingClientRect(), y = (e.clientY - own.top) / own.height * r.h;
            const i = Math.floor((x - 208.4) / (623 / r.it.n));
            if (y >= 105 && i >= 0 && i < r.it.n) { edit = { id: r.it.id, i }; sendSlider(r.it); finishEdit(); render(); return; }
            if (!same) { render(); return; }
        }
        press();
    }

    function renderPane(wrap, p, frow) {
        const it = frow && frow.it;
        const src = !it ? {} : it.kind === 'opt' ? it.of.options[it.i] : it.kind === 'drop' ? it.options[it.sel] || it : it;
        const pane = el('div', 'pane'); wrap.appendChild(pane);
        const file = src.img ? '/maps-previews/preview-' + src.img + '.png' : '';
        if (file) {
            if (!paneImg || paneSrc !== file) {
                paneImg = el('img', 'fresh'); paneImg.src = file; paneImg.alt = '';
                const mine = paneImg; setTimeout(() => mine.classList.remove('fresh'), 320);
            }
            paneSrc = file;
            pane.appendChild(paneImg);
        }
        const lines = src.help ? L.wrap(src.help, 'caption', L.isBmw() ? 791 : 782, 3) : [];
        lines.forEach((l, i) => pane.appendChild(T(1048, 668 - (lines.length - 1 - i) * 56, l, 'caption', { color: GREY })));
    }

    /**
     * Where a pop-up list goes: beside its value box, never over it, on the side with more room. The car's
     * place for lists of 5 and more is in no capture; here the list shows what fits and scrolls. If not even
     * 3 entries fit, the page moves a little (shift) while the list is open. T0: the row's top on the display.
     */
    function popupPlace(T0, n) {
        const least = Math.min(n, 3), fit = (t) => [Math.floor((L.H - t - 104 - 11) / 109), Math.floor((t - 87) / 109)];
        let shift = 0, f = fit(T0);
        if (Math.max(f[0], f[1]) < least) {
            const up = T0 - (L.H - 104 - 11 - 109 * least), down = 87 + 109 * least - T0;
            shift = up <= down ? up : -down; f = fit(T0 - shift);
        }
        const below = f[0] >= Math.min(n, f[1]), show = Math.min(n, below ? f[0] : f[1]), h = 109 * show + 11;
        return { shift, show, h, top: T0 - shift + (below ? 104 : 10 - h) };
    }
    function renderPopup() {
        const n = popup.rows.length, { show, h, top } = popup.place || popupPlace(V0, n);
        const away = el('div', 'hit'); away.style.cssText = 'left:0;top:0;width:1920px;height:720px'; away.onclick = () => { popup = null; render(); };
        root.appendChild(away);
        const w = Math.min(1224, Math.max(428, 40 + Math.max(...popup.rows.map((r) => L.width(r, 'list')))));
        const from = Math.max(0, Math.min(n - show, popup.focus - Math.floor(show / 2)));
        const pop = el('div', 'pop'); pop.style.cssText = 'top:' + top + 'px;width:' + w + 'px;height:' + h + 'px';
        ['fill', 'w', 'l', 'r', 'bb'].forEach((c) => pop.appendChild(el('div', c)));
        const clip = el('div', 'clip'); pop.appendChild(clip);
        for (let i = from; i < from + show; i++) if (i === popup.focus) clip.appendChild(L.focusFrame(109 * (i - from), 104, true));
        for (let i = from; i < from + show; i++) {
            const y = 109 * (i - from);
            clip.appendChild(T(30.4, y + 72, popup.rows[i], 'list', { cls: 'sh', scale: Math.min(1, (w - 36) / L.width(popup.rows[i], 'list')) }));
            const hit = el('div', 'hit'); hit.style.cssText = 'left:0;right:0;top:' + y + 'px;height:104px';
            hit.onclick = () => { popup.focus = i; press(); };
            clip.appendChild(hit);
        }
        root.appendChild(pop);
        if (n > show) {
            const track = h - 20, th = track * show / n, y0 = top + 10 + track * from / n;
            root.appendChild(L.scrollThumb(666 + w - 9, 5, y0, y0 + th));
        }
        root.appendChild(L.chevron(666 - 34.4, top + h / 2 - 6));
    }

    /* ---------------- menu, sections, apps ---------------- */
    const LAYOUT_ICON = (x, y, c) => svg('<path d="M' + x + ' ' + y + 'h27v24h-27zM' + (x + 30) + ' ' + y + 'h24v10h-24zM' + (x + 30) + ' ' + (y + 14) + 'h24v10h-24z" fill="' + c + '"/>');
    /** a small map of made-up streets, for the menu's map widget and the map page */
    function mapSvg(x, y, w, h, dy) {
        const id = 'mc' + x, k = 'fill="none" stroke-linejoin="round" stroke-linecap="round"';
        const roads = 'M-20 150L120 170L210 140L330 210L520 190L700 240L880 200M60 -20L110 90L95 260L150 390L130 620M860 60L740 110L690 240L730 380L700 620M-20 420L150 390L320 440L470 400L640 450L880 410M250 -20L330 210L320 440L380 620M560 -20L520 190L640 450L600 620';
        return svg('<defs><clipPath id="' + id + '"><rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '"/></clipPath></defs><g clip-path="url(#' + id + ')"><rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="#c3c5c9"/>' +
            '<g transform="translate(' + x + ' ' + (y + (dy || 0)) + ') scale(' + (w / 838) + ')"><path d="M640 -20Q600 120 660 220T640 420T700 640" ' + k + ' stroke="#8fa9c9" stroke-width="7"/>' +
            '<path d="M0 60L200 40L420 80L600 40L840 90M20 520L260 560L520 520L840 560M430 -10L400 130L440 320L420 620" ' + k + ' stroke="#a5a6aa" stroke-width="3"/>' +
            '<path d="' + roads + '" ' + k + ' stroke="#a8611f" stroke-width="11"/><path d="' + roads + '" ' + k + ' stroke="#f3c46c" stroke-width="7"/>' +
            '<path d="M430 -20L390 120L410 240L370 330L418 420L424 640" ' + k + ' stroke="#2a2a2c" stroke-width="19"/><path d="M430 -20L390 120L410 240L370 330L418 400" ' + k + ' stroke="#fff" stroke-width="13"/>' +
            '<circle cx="420" cy="392" r="42" fill="none" stroke="#fff" stroke-width="7"/><path d="M420 372L440 416L420 406L400 416Z" fill="#ff6a00" stroke="#8a3500" stroke-width="2"/></g></g>');
    }
    const widgetLine = (x, y, w) => svg('<path d="M' + x + ' ' + y + 'H' + (x + 138) + 'L' + (x + 126) + ' ' + (y + 9) + 'H' + x + 'Z" fill="#fff"/><path d="M' + (x + 147) + ' ' + y + 'H' + (x + w) + 'V' + (y + 4) + 'H' + (x + 143) + 'Z" fill="#86858a"/>');
    function hit(x, y, w, h, fn, label) {
        const d = el('div', 'hit'); d.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px';
        if (label) d.setAttribute('aria-label', label);
        d.onclick = fn; root.appendChild(d); return d;
    }
    function sfoc(x, y, w, h, into) { const f = el('div', 'sfoc'); f.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px'; ['u', 'd', 'f', 'a', 'b'].forEach((c) => f.appendChild(el('div', c))); (into || root).appendChild(f); }

    function renderHome(now) {
        const f = focused(), bar = el('div', 'bar'); root.appendChild(bar);
        SECTIONS.forEach((s, i) => {
            const y = 88 + Math.round(i * 129.3);
            if (f.id === s.id) { sfoc(0, y - 45, 136, 128, bar); root.appendChild(L.chevron(166.5, 383, true)); }
            bar.appendChild(L.icon(s.icon, 70, y, 1.1, '#fff', 3));
            bar.appendChild(T(70, y + 64, s.label, 'bar', { align: 'center' }));
            hit(0, y - 45, 138, 128, () => { focus[pageKey()] = s.id; press(); }, s.label);
        });
        root.appendChild(LAYOUT_ICON(186, 33, '#b4b4ba'));
        root.appendChild(widgetLine(175, 93, 838)); root.appendChild(mapSvg(175, 104, 838, 568));
        hit(175, 93, 838, 580, () => { stack = [{ v: 'home' }]; go({ v: 'navmap' }); }, 'Karte');
        root.appendChild(widgetLine(1049, 93, 838));
        const on = phoneOn();
        root.appendChild(T(1049, 164, on ? 'Beispieltitel' : 'Radio', 'wtitle', { weight: 400 }));
        root.appendChild(T(1049, 220, on ? 'Beispielinterpret · CarPlay' : 'Beispielsender', 'wsub', { color: '#a3a3a8' }));
        root.appendChild(svg('<rect x="1694" y="122" width="194" height="194" fill="#25262a" stroke="#6c6d72" stroke-width="2"/><circle cx="1791" cy="219" r="58" fill="none" stroke="#8a8b91" stroke-width="5"/><path d="M1774 246V196L1814 187V236" fill="none" stroke="#d5d5da" stroke-width="6"/><ellipse cx="1765" cy="247" rx="10" ry="8" fill="#d5d5da"/><ellipse cx="1805" cy="237" rx="10" ry="8" fill="#d5d5da"/><path d="M1694 326H1812" stroke="#e15202" stroke-width="5"/><path d="M1812 326H1888" stroke="#4a4a4e" stroke-width="3"/>'));
        hit(1049, 93, 838, 290, () => { stack = [{ v: 'home' }]; go({ v: 'section', id: 'media' }); }, 'MEDIA');
        root.appendChild(widgetLine(1049, 402, 838));
        root.appendChild(T(1049, 473, 'Kommunikation', 'wtitle', { weight: 400 }));
        root.appendChild(T(1049, 529, on ? 'iPhone verbunden' : 'Kein Telefon verbunden', 'wsub', { color: '#a3a3a8' }));
        root.appendChild(T(1780, 590, String(now.getDate()), 'wbig', { align: 'center' }));
        root.appendChild(T(1780, 646, now.toLocaleDateString('de-DE', { month: 'long' }), 'wsub', { align: 'center', color: '#c9c9cf' }));
        hit(1049, 402, 838, 270, () => { stack = [{ v: 'home' }]; go({ v: 'section', id: 'com' }); }, 'COM');
    }
    function renderSection() {
        const s = SECTIONS.find((x) => x.id === cur().id), f = focused();
        const panel = el('div', 'sect'); root.appendChild(panel);
        s.items.forEach(([label, icon], i) => {
            const y = 8 + i * 92, on = f.id === label;
            if (i) { const l = el('div', 'ssep'); l.style.cssText = 'left:0;width:620px;top:' + y + 'px'; panel.appendChild(l); }
            if (on) sfoc(0, y, 626, 90, panel);
            panel.appendChild(L.icon(icon, 50, y + 46, 1, '#f0f0f2', 2.6));
            panel.appendChild(T(114, y + 63, L.fit(label, 'sect', 500), 'sect', { cls: 'sh' }));
            hit(0, 84 + y, 637, 92, () => { focus[pageKey()] = label; press(); }, label);
        });
        root.appendChild(L.chevron(668, 383, true));
        root.appendChild(L.icon(s.icon, 1280, 400, 6.5, '#37383c', 5));
    }
    function renderApps() {
        root.appendChild(el('div', 'strip'));
        root.appendChild(L.icon('apps', 36, 397, 0.95, '#8c8c92', 2.4));
        const f = focused(), items = APPS(), row = Math.floor(items.findIndex((x) => x.id === f.id) / 5);
        const rowsN = Math.ceil(items.length / 5), top = Math.max(0, Math.min((rowsN - 2) * 274, (row - 1) * 274));
        items.forEach((a, i) => {
            const x = 424 + (i % 5) * 314, y = 186 + Math.floor(i / 5) * 274 - top;
            if (y < 0 || y > 800) return;
            if (a.id === f.id) { const g = el('div', 'gfoc'); g.style.cssText = 'left:' + (x - 74) + 'px;top:' + (y - 72) + 'px;width:148px;height:144px'; root.appendChild(g); }
            if (a.img) { const im = el('img'); im.src = a.img; im.alt = ''; im.style.cssText = 'left:' + (x - 63) + 'px;top:' + (y - 63) + 'px;width:126px;height:126px'; root.appendChild(im); }
            else root.appendChild(svg('<g transform="translate(' + x + ' ' + y + ')">' + APPICON[a.icon] + '</g>'));
            L.wrap(a.label, 'grid', 292, 2).forEach((l, n) => root.appendChild(T(x, y + 116 + n * 44, l, 'grid', { align: 'center' })));
            hit(x - 150, y - 80, 300, 250, () => { focus[pageKey()] = a.id; press(); }, a.label);
        });
    }
    function renderCarplay() {
        const c = document.createElement('canvas'); c.width = 1790; c.height = 720; c.style.cssText = 'left:130px;top:0;width:1790px;height:720px';
        root.appendChild(c);
        if (hooks.drawPhone) hooks.drawPhone(c.getContext('2d'), 1790, 720);
        const now = new Date();
        root.appendChild(svg('<rect width="130" height="720" fill="#101114"/>' +
            '<rect x="27" y="196" width="76" height="76" rx="18" fill="#3f8ef0"/><path d="M65 210L84 256L65 246L46 256Z" fill="#fff"/>' +
            '<rect x="27" y="298" width="76" height="76" rx="18" fill="#e8415a"/><path d="M56 352V322L80 316V346" fill="none" stroke="#fff" stroke-width="5"/>' +
            '<rect x="27" y="400" width="76" height="76" rx="18" fill="#35c759"/><circle cx="65" cy="438" r="19" fill="none" stroke="#fff" stroke-width="6"/>' +
            '<g fill="#fff"><rect x="42" y="620" width="20" height="20" rx="5"/><rect x="68" y="620" width="20" height="20" rx="5"/><rect x="42" y="646" width="20" height="20" rx="5"/><rect x="68" y="646" width="20" height="20" rx="5"/></g>'));
        root.appendChild(T(65, 76, now.getHours() + ':' + String(now.getMinutes()).padStart(2, '0'), 'bar', { align: 'center', weight: 600 }));
        hit(0, 590, 130, 130, back, 'Zurück');
    }
    function renderQuick() {
        const d = el('div', 'quick'); d.style.cssText = 'left:0;top:0;width:1920px;height:720px;background:rgba(0,0,0,.74)';
        d.classList.add('hit'); d.onclick = () => { quick = null; render(); };
        root.appendChild(d);
        const b = el('div'); b.style.cssText = 'left:0;top:0;width:1920px;height:175px;background:linear-gradient(180deg,#1b1c1e,#27282b)'; root.appendChild(b);
        QUICK.forEach(([label, icon], i) => {
            const x = 76 + i * 294;
            if (i === quick.focus) { const q = el('div'); q.style.cssText = 'left:' + x + 'px;top:0;width:294px;height:175px;background:linear-gradient(180deg,#36201b,#46221a);border-bottom:4px solid #b5400e'; root.appendChild(q); }
            root.appendChild(svg('<path d="M' + (x + 294) + ' 6V170" stroke="#4d4e51" stroke-width="1.5"/>'));
            if (icon === 'layout') root.appendChild(LAYOUT_ICON(x + 120, 67, '#fff'));
            else if (icon === 'off') root.appendChild(svg('<g transform="translate(' + (x + 147) + ' 79)" fill="none" stroke="#fff" stroke-width="3"><rect x="-26" y="-20" width="52" height="32" rx="3"/><path d="M-10 21H10M-20 18L20 -26"/></g>'));
            else root.appendChild(L.icon(icon, x + 147, 79, 1, '#fff', 2.8));
            root.appendChild(T(x + 147, 146, L.fit(label, 'quick', 284), 'quick', { align: 'center' }));
            hit(x, 0, 294, 175, () => { quick.focus = i; press(); }, label);
        });
        root.appendChild(svg('<path d="M0 175H1318L1323 180H0Z" fill="#fff"/><path d="M0 182.5H1920" stroke="#fff" stroke-width="1.5"/><path d="M1313 186H1403L1394 197H1322Z" fill="#fff"/><path d="M1345 191.5H1373" stroke="#222" stroke-width="3"/>'));
    }

    /* ---------------- render ---------------- */
    /* a redraw replaces the element under a pressed mouse button, and the browser then drops the click: wait for the release */
    let held = 0, late = false;
    const holding = () => held && Date.now() - held < 3000;
    function render() {
        if (!root) return;
        if (holding()) { late = true; return; }
        if (cur().v === 'carplay' && !phoneOn()) stack[stack.length - 1] = { v: 'devices' };
        root.textContent = '';
        if (screenOff) { const d = el('div', 'dark hit'); d.onclick = wake; root.appendChild(d); return; }
        const now = new Date(), c = cur(), on = phoneOn();
        if (c.v === 'carplay') { renderCarplay(); if (quick) renderQuick(); return; }
        const p = isList() ? page() : null;
        if (c.v === 'navmap') root.appendChild(mapSvg(108, 84, 1812, 636, -420));
        const line = c.v === 'home' ? '' : c.v === 'section' ? 'section' : p && p.split ? 'split' : 'wide';
        const title = p ? p.title : c.v === 'apps' ? 'Installierte Apps' : c.v === 'navmap' ? 'Karte' : '';
        root.appendChild(L.topBar({ home: c.v !== 'home', title, line, dim: !!popup, now, phone: on }));
        if (c.v === 'home') renderHome(now);
        else if (c.v === 'section') renderSection();
        else if (c.v === 'apps') renderApps();
        else if (p) renderList(p);
        if (c.v !== 'home') hit(0, 0, 100, 78, home, 'Hauptmenü');
        hit(1490, 0, 66, 78, () => tilt('up'), 'Schnellzugriff');
        if (c.v !== 'home' && !popup) {
            const x = c.v === 'apps' ? 84 : c.v === 'section' ? 0 : p && p.split ? 44.6 : 43.6;
            if (x) { root.appendChild(L.chevron(x, p && p.split ? 399.5 : 398.5)); hit(0, 300, 108, 200, back, 'Zurück'); }
        }
        if (quick) renderQuick();
    }

    /* ---------------- controller ---------------- */
    function wake() { screenOff = false; render(); }
    const clamp = (v, n) => Math.max(0, Math.min(n - 1, v));
    /* a slider sends one change at a time, the newest value last */
    let sending = false, unsent = null;
    function sendSlider(it) {
        unsent = { it, i: edit.i };
        if (sending) return;
        sending = true;
        const next = () => {
            if (!unsent) { sending = false; if (edit && edit.done) { edit = null; render(); } return; }
            const u = unsent; unsent = null;
            Promise.resolve(u.it.set(u.i)).then(next, next);
        };
        next();
    }
    function finishEdit() { if (!edit) return; if (sending) edit.done = true; else edit = null; }

    function turn(d) {
        if (screenOff) return wake();
        if (quick) { quick.focus = clamp(quick.focus + d, QUICK.length); return render(); }
        if (popup) { popup.focus = clamp(popup.focus + d, popup.rows.length); return render(); }
        const list = targets(), f = focused(list);
        if (!f) return undefined;
        if (open) { const it = list.find((x) => x.id === open.id); if (it) open.focus = clamp(open.focus + d, it.options.length); else open = null; return render(); }
        if (edit && !edit.done && edit.id === f.id) { const i = clamp(edit.i + d, f.n); if (i !== edit.i) { edit.i = i; sendSlider(f); } return render(); }
        focus[pageKey()] = list[clamp(list.indexOf(f) + d, list.length)].id;
        return render();
    }
    let leaving = null;                            // BACK was pressed on this page of LiveCockpit, the app has not answered yet
    const topPage = () => hmiState.stack[hmiState.stack.length - 1] || '';
    function press() {
        if (screenOff) return wake();
        if (leaving && !quick && cur().v === 'lc' && leaving.page === topPage() && Date.now() < leaving.until) return undefined;
        if (quick) { const q = QUICK[quick.focus]; quick = null; (q[2] || stub(q[0]))(); return undefined; }
        if (popup) { const p = popup; popup = null; if (p.focus !== p.sel) p.pick(p.focus); return render(); }
        const it = focused();
        if (!it) return undefined;
        if (open) { const o = open; open = null; if (it.id === o.id && o.focus !== it.sel) it.pick(o.focus); return render(); }
        focus[pageKey()] = it.id;
        if (it.off) return render();
        if (it.kind === 'drop') {
            const at = Math.max(0, it.sel);
            if (page().split) open = { id: it.id, focus: at }; else popup = { id: it.id, rows: it.options.map((o) => o.label), sel: it.sel, focus: at, pick: it.pick };
        } else if (it.kind === 'slider') {
            if (edit && !edit.done) finishEdit(); else edit = { id: it.id, i: sliderValue(it) };
        } else if (it.act) it.act();
        return render();
    }
    function back() {
        if (screenOff) return wake();
        if (quick) quick = null;
        else if (popup) popup = null;
        else if (open) open = null;
        else if (edit && !edit.done) finishEdit();
        else if (cur().v === 'lc') { post('/hmi', { a: 'back' }); if (hmiState.stack.length <= 1) stack.pop(); else leaving = { page: topPage(), until: Date.now() + 1000 }; }
        else if (stack.length > 1) stack.pop();
        return render();
    }
    function leaveApp() { if (stack.some((s) => s.v === 'lc')) post('/hmi', { a: 'home' }); popup = open = edit = quick = null; }
    function home() { if (screenOff) return wake(); leaveApp(); stack = [{ v: 'home' }]; return render(); }
    /** the controller's direct keys: media | com | nav | car | apps | map | option */
    function key(k) {
        if (screenOff) return wake();
        if (k === 'option') { if (cur().title !== 'Optionen') stub('Optionen')(); return undefined; }
        leaveApp();
        stack = [{ v: 'home' }, k === 'map' ? { v: 'navmap' } : { v: 'section', id: k }];
        return render();
    }
    function tilt(dir) {
        if (screenOff) return wake();
        if (dir === 'left') return back();
        if (dir === 'up') { if (!popup && !quick) { open = null; finishEdit(); quick = { focus: 0 }; } return render(); }
        if (dir === 'down') { quick = null; return render(); }
        const v = cur().v;
        if (!quick && !popup && (v === 'home' || v === 'section')) return press();
        return undefined;
    }

    // one notch of a mouse wheel is one step; a touchpad's small deltas add up
    let wheelSum = 0, wheelAt = 0;
    function wheel(e) {
        e.preventDefault();
        const now = Date.now(); if (now - wheelAt > 250) wheelSum = 0; wheelAt = now;
        wheelSum += e.deltaMode ? e.deltaY * 40 : e.deltaY;
        while (Math.abs(wheelSum) >= 80) { turn(wheelSum > 0 ? 1 : -1); wheelSum -= Math.sign(wheelSum) * 100; if (Math.abs(wheelSum) < 80) wheelSum = 0; }
    }

    /* ---------------- public ---------------- */
    window.IDrive = {
        mount(container, opts) {
            host = container; hooks = opts || {};
            L.install(render);
            root = el('div', 'idr'); host.appendChild(root);
            const fitIt = () => { const s = host.clientWidth / L.W; root.style.transform = 'scale(' + s + ')'; host.style.height = (L.H * s) + 'px'; };
            new ResizeObserver(fitIt).observe(host); fitIt();
            host.tabIndex = 0;
            const KEYS = { ArrowDown: () => turn(1), ArrowUp: () => turn(-1), ArrowLeft: () => tilt('left'), ArrowRight: () => tilt('right'), PageUp: () => tilt('up'), PageDown: () => tilt('down'),
                Enter: press, ' ': press, Backspace: back, Escape: back, Home: home, h: home, H: home };
            host.addEventListener('keydown', (e) => {
                if (e.ctrlKey || e.altKey || e.metaKey || !Object.prototype.hasOwnProperty.call(KEYS, e.key)) return;
                KEYS[e.key](); e.preventDefault();
            });
            host.addEventListener('wheel', wheel, { passive: false });
            host.addEventListener('pointerdown', () => { held = Date.now(); });
            const release = () => { if (held) setTimeout(() => { held = 0; if (late) { late = false; render(); } }, 0); };
            window.addEventListener('pointerup', release); window.addEventListener('pointercancel', release);
            // the app's own screen description; the app may still be starting, so ask until it is there
            const loadRhmi = () => fetch('/hmi?lang=de_DE').then((r) => r.json()).then((d) => {
                if (d.error) throw new Error(d.error);
                const names = {};
                Object.values(d.containers).forEach((c) => { if (c.type === 'state') names[c.name] = c; });
                rhmi = d; byName = names;
                render();
            }).catch(() => { setTimeout(loadRhmi, 2000); });
            loadRhmi();
            setInterval(render, 15000);
            render();
        },
        turn, press, back, menu: home, key, tilt, wheel,
        focus() { if (host) host.focus({ preventScroll: true }); },
        onHmi(m) {
            const was = topPage(), next = { stack: m.stack || [], comps: m.comps || {} }, txt = JSON.stringify(next);
            // the app reports about 4 times a second, mostly nothing new
            if (txt === hmiText && !(entering && !next.stack.length)) return;
            hmiText = txt; hmiState = next;
            if (was !== topPage()) { leaving = null; if (cur().v === 'lc') popup = open = edit = null; }
            if (hmiState.stack.length) entering = 0;
            // the app went home by itself (not: it is still opening)
            if (!hmiState.stack.length && Date.now() - entering > 3000) { const i = stack.findIndex((s) => s.v === 'lc'); if (i > 0) { stack.length = i; popup = null; } }
            if (cur().v === 'lc' || was) render();
        },
        onMaps(m) {
            mapsState = m;
            // a row that is gone takes its open list or slider edit with it
            if (page().split && (open || edit)) { const ids = page().items.map((x) => x.id); if (open && !ids.includes(open.id)) open = null; if (edit && !ids.includes(edit.id)) edit = null; }
            render();
        },
        refresh: render,
    };
}());

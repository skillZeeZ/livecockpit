'use strict';
/*
 * bench/idrive.js - the emulator's central display (CID, 1920x720) as iDrive 7 shows apps:
 * main menu -> Apps -> an app's screens. LiveCockpit's screens are its real RHMI description
 * (rhmiData/uiDescription + the de_DE strings) with everything the running app writes into its
 * components; "Maps on cluster" is the emulated page from maps_emulator.js.
 *
 * Controller: arrow up/down or the wheel turn, Enter presses, Backspace/Escape is BACK, Home/H is MENU.
 */
(function () {
    const W = 1920, H = 720;
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json().catch(() => ({}))).catch(() => ({}));

    const css = `
    .idr { position: relative; width: ${W}px; height: ${H}px; transform-origin: 0 0; overflow: hidden; color: #e9eef5;
      font: 400 34px/1.25 "Segoe UI", system-ui, sans-serif; background: radial-gradient(1200px 600px at 70% 10%, #1b2a40 0%, #0b111b 55%, #05080d 100%); user-select: none; }
    .idr-bar { position: absolute; left: 0; right: 0; top: 0; height: 64px; display: flex; align-items: center; justify-content: space-between; padding: 0 36px;
      font-size: 26px; color: #b9c6d6; border-bottom: 1px solid rgba(255,255,255,.06); background: linear-gradient(#0d141f, rgba(13,20,31,0)); }
    .idr-bar b { color: #fff; font-weight: 600; }
    .idr-body { position: absolute; left: 0; right: 0; top: 64px; bottom: 0; display: flex; }
    .idr-col { width: 860px; padding: 26px 0 0 70px; position: relative; }
    .idr-title { font-size: 40px; font-weight: 300; color: #fff; margin: 0 0 18px; display: flex; align-items: center; gap: 18px; }
    .idr-title .back { font-size: 30px; color: #8aa0ba; }
    .idr-list { position: relative; height: 560px; overflow: hidden; }
    .idr-scroll { position: absolute; left: 0; right: 0; top: 0; transition: top .15s ease; }
    .idr-item { height: 92px; display: flex; align-items: center; gap: 22px; padding: 0 28px; margin-right: 20px; border-radius: 6px; position: relative; cursor: pointer;
      border: 2px solid transparent; }
    .idr-item .ico { width: 54px; height: 54px; border-radius: 12px; flex: none; display: grid; place-items: center; font-size: 30px; background: #1d2b3d; color: #9fc3ff; }
    .idr-item .ico img { width: 54px; height: 54px; border-radius: 12px; }
    .idr-item .tx { flex: 1; min-width: 0; }
    .idr-item .l1 { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .idr-item .l2 { font-size: 25px; color: #8fa3bb; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .idr-item .rt { font-size: 27px; color: #8fb6ff; white-space: nowrap; max-width: 330px; overflow: hidden; text-overflow: ellipsis; }
    .idr-item .chev { color: #5d708a; font-size: 30px; }
    .idr-item.off { opacity: .38; }
    .idr-item.focus { background: linear-gradient(90deg, rgba(70,140,255,.30), rgba(70,140,255,.08)); border-color: rgba(120,175,255,.75); }
    .idr-item.info { cursor: default; }
    .idr-sep { height: 1px; background: rgba(255,255,255,.07); margin: 0 48px 0 28px; }
    .idr-box { width: 44px; height: 44px; border: 3px solid #8fa3bb; border-radius: 6px; flex: none; display: grid; place-items: center; font-size: 32px; color: #fff; }
    .idr-box.on { background: #2f7cf6; border-color: #2f7cf6; }
    .idr-radio { width: 40px; height: 40px; border: 3px solid #8fa3bb; border-radius: 50%; flex: none; position: relative; }
    .idr-radio.on { border-color: #2f7cf6; } .idr-radio.on::after { content: ''; position: absolute; inset: 7px; border-radius: 50%; background: #2f7cf6; }
    .idr-side { flex: 1; padding: 40px 70px 0 30px; color: #93a6bd; font-size: 28px; border-left: 1px solid rgba(255,255,255,.06); }
    .idr-side h4 { margin: 0 0 14px; color: #dbe5f1; font-size: 32px; font-weight: 400; }
    .idr-side .big { font-size: 90px; color: #fff; font-weight: 200; line-height: 1; margin-bottom: 8px; }
    .idr-pop { position: absolute; left: 930px; top: 90px; width: 900px; max-height: 600px; background: #0f1826; border: 1px solid #2a3c55; border-radius: 10px; padding: 16px 0;
      box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    .idr-pop .hd { font-size: 28px; color: #8fa3bb; padding: 0 30px 10px; }
    .idr-scrollbar { position: absolute; right: 0; top: 0; width: 6px; border-radius: 3px; background: rgba(255,255,255,.08); height: 100%; }
    .idr-scrollbar i { position: absolute; left: 0; right: 0; background: #6f8db3; border-radius: 3px; }
    `;
    const style = el('style'); style.textContent = css; document.head.appendChild(style);

    /* ---------------- state ---------------- */
    let host = null, root = null;
    let view = 'menu';                 // menu | apps | lc | maps | stub
    let stubTitle = '';
    let focusIdx = { };                // per view key: index
    let popup = null;                  // { title, rows: [text], sel, onPick }
    let rhmi = null;                   // { containers, strings }
    let byName = {};                   // state name -> container
    let hmiState = { stack: [], comps: {} };
    let mapsState = null;
    let hooks = {};                    // phone toggle etc. from the page
    let clock = () => new Date();

    function str(v) {
        if (!v) return '';
        if (v.type === 'StringId') return (rhmi && rhmi.strings[v.value]) || '';
        return String(v.value || '');
    }

    /* ---------------- views -> items ---------------- */
    // item: { label, sub, right, icon, kind: 'nav'|'check'|'radio'|'drop'|'button'|'info', on, off, act() }
    function menuItems() {
        const coming = (t) => () => { view = 'stub'; stubTitle = t; render(); };
        return [
            { icon: '☎', label: 'Kommunikation', kind: 'nav', act: coming('Kommunikation') },
            { icon: '♫', label: 'Media / Radio', kind: 'nav', act: coming('Media / Radio') },
            { icon: '➤', label: 'Navigation', kind: 'nav', act: coming('Navigation') },
            { icon: '⚙', label: 'Mein Fahrzeug', kind: 'nav', act: coming('Mein Fahrzeug') },
            { icon: '▦', label: 'Apps', kind: 'nav', act: () => { view = 'apps'; render(); } },
            { icon: '✉', label: 'Benachrichtigungen', kind: 'nav', act: coming('Benachrichtigungen') },
        ];
    }
    function appsItems() {
        const phoneOn = hooks.phoneOn ? hooks.phoneOn() : false;
        return [
            { iconImg: '/icon/livecockpit.png', label: 'LiveCockpit', kind: 'nav', act: () => { view = 'lc'; post('/hmi', { a: 'enter' }); render(); } },
            { icon: '🗺', label: 'Maps on cluster', kind: 'nav', act: () => { view = 'maps'; render(); } },
            { icon: '📱', label: 'Apple CarPlay', sub: phoneOn ? 'Verbunden, Navigation läuft' : 'Telefon getrennt', kind: 'check', on: phoneOn,
              act: () => { if (hooks.setPhone) hooks.setPhone(!phoneOn); render(); } },
        ];
    }
    function lcItems() {
        const top = hmiState.stack[hmiState.stack.length - 1];
        const c = top && byName[top];
        if (!c) return { title: 'LiveCockpit', items: [{ label: rhmi ? 'Startet…' : 'RHMI wird geladen…', kind: 'info' }] };
        let title = '';
        const items = [];
        const comps = Object.keys(c.components || {}).sort((a, b) => a - b).map((k) => c.components[k]);
        comps.forEach((x) => {
            const o = hmiState.comps[x.name] || {};
            if (x.type === 'title') { title = o.text || str(x.rows && x.rows[0] && x.rows[0].Text); return; }
            const visible = o.visible !== undefined ? o.visible : !(x.properties && x.properties.Visible && x.properties.Visible.value === 0);
            if (!visible) return;
            const enabled = o.enabled !== false;
            const r0 = (x.rows && x.rows[0]) || {};
            const cell = (o.cells && o.cells[0]) || {};
            const click = (row) => post('/hmi', { a: 'click', id: x.name, row });
            if (x.type === 'checkBox') {
                items.push({ kind: 'check', label: o.text || str(r0.Text), on: !!o.checked, off: !enabled, act: () => click() });
            } else if (x.type === 'dropDownMenu') {
                const rows = (x.rows || []).map((r) => str(r.ItemText));
                const sel = o.selected !== undefined ? o.selected : ((x.cells && x.cells.SelectedItem && x.cells.SelectedItem.value) || 0);
                const head = (o.cells && o.cells[0] && o.cells[0].HeaderText) || str(x.cells && x.cells.HeaderText);
                items.push({ kind: 'drop', label: head, right: rows[sel] || '', off: !enabled,
                    act: () => { popup = { title: head, rows, sel, onPick: (i) => click(i) }; render(); } });
            } else if (x.type === 'button') {
                if (r0.Text1stRow !== undefined) {
                    items.push({ kind: 'button', label: cell.Text1stRow !== undefined ? cell.Text1stRow : (o.text || str(r0.Text1stRow)),
                        sub: cell.Text2ndRow !== undefined ? cell.Text2ndRow : str(r0.Text2ndRow), off: !enabled, act: () => click() });
                } else {
                    const label = o.text || str(r0.Text);
                    items.push({ kind: /\.\.\.$|…$/.test(label) ? 'nav' : 'button', label, off: !enabled, act: () => click() });
                }
            }
        });
        return { title: title || top, items };
    }
    const SHOW_ON = { cluster: 'Kombi', hud: 'HUD (experimentell)', both: 'Kombi und HUD (experimentell)', off: 'Aus' };
    const CARD = { off: 'Aus', bottom: 'Unter dem Pfeil', top: 'Oben' };
    const COLOURS = { auto: 'Auto', day: 'Hell', night: 'Dunkel' };
    const STATUS = { patched: 'Gepatcht', 'patched-after-restart': 'Nach Neustart gepatcht', 'removed-after-restart': 'Nach Neustart entfernt', removed: 'Entfernt' };
    function mapsItems() {
        const m = mapsState;
        if (!m) return { title: 'Maps on cluster', items: [{ label: 'Wird geladen…', kind: 'info' }] };
        const set = (key, value) => post('/maps', { cmd: 'set', key, value });
        const cmd = (o) => post('/maps', o);
        const choice = (label, key, texts) => ({ kind: 'drop', label, right: texts[m[key]],
            act: () => { const keys = m.choices[key]; popup = { title: label, rows: keys.map((k) => texts[k]), sel: keys.indexOf(m[key]), onPick: (i) => set(key, keys[i]) }; render(); } });
        const steps = (label, key, unit) => { const r = m.choices[key], vals = []; for (let v = r.min; v <= r.max; v += r.step) vals.push(v);
            return { kind: 'drop', label, right: m[key] + unit, act: () => { popup = { title: label, rows: vals.map((v) => v + unit), sel: vals.indexOf(m[key]), onPick: (i) => set(key, vals[i]) }; render(); } }; };
        const check = (label, key) => ({ kind: 'check', label, on: !!m[key], act: () => set(key, !m[key]) });
        const head = (t) => ({ kind: 'head', label: t });
        const items = [
            head('Allgemein'),
            { kind: 'info', label: 'Karte im Kombi: ' + (m.showOn === 'off' || m.showOn === 'hud' ? 'Aus' : ((hooks.phoneOn && hooks.phoneOn()) ? 'Zeigt Karte' : 'Warten auf Telefon')) },
            choice('Anzeigen auf', 'showOn', SHOW_ON),
            check('Eigene Einstellungen für diesen Fahrer', 'ownSettings'),
            check('BMW-Abbiegehinweis ausblenden', 'hideBmwTurn'),
            choice('Abbiegekarte', 'turnCard', CARD),
            steps('Größe', 'cardSize', ' %'),
            { kind: 'button', label: 'Beispiel anzeigen', off: m.turnCard === 'off', act: () => cmd({ cmd: 'example' }) },
            { kind: 'nav', label: 'Protokolle', act: () => { view = 'stub'; stubTitle = 'Protokolle'; render(); } },
            head('Head-up-Display'),
            { kind: 'info', label: 'HUD-Karte: ' + (m.showOn === 'hud' || m.showOn === 'both' ? 'Zeigt Karte' : 'Aus') },
            check('HUD-Karte über BMW-Pop-ups behalten', 'hudKeep'),
            steps('Größe', 'hudSize', ' %'),
            { kind: 'button', label: 'Nach links', act: () => cmd({ cmd: 'hud-move', dir: 'left' }) },
            { kind: 'button', label: 'Nach rechts', act: () => cmd({ cmd: 'hud-move', dir: 'right' }) },
            { kind: 'button', label: 'Nach oben', act: () => cmd({ cmd: 'hud-move', dir: 'up' }) },
            { kind: 'button', label: 'Nach unten', act: () => cmd({ cmd: 'hud-move', dir: 'down' }) },
            { kind: 'button', label: 'Zentrieren', sub: 'Position ' + m.hudX + ', ' + m.hudY, act: () => cmd({ cmd: 'hud-move', dir: 'centre' }) },
            head('CarPlay'),
            { kind: 'info', label: 'Status: ' + (STATUS[m.cp] || m.cp) },
            { kind: 'button', label: 'Patchen', act: () => cmd({ cmd: 'patch', phone: 'cp' }) },
            { kind: 'button', label: 'Patch entfernen', act: () => cmd({ cmd: 'unpatch', phone: 'cp' }) },
            choice('Kartenfarben im Kombi', 'colours', COLOURS),
            check('Gleiche Apple-Karten-Ansicht auf beiden Bildschirmen', 'sameView'),
            head('Android Auto'),
            { kind: 'info', label: 'Status: ' + (STATUS[m.aa] || m.aa) },
            { kind: 'button', label: 'Patchen', act: () => cmd({ cmd: 'patch', phone: 'aa' }) },
            { kind: 'button', label: 'Patch entfernen', act: () => cmd({ cmd: 'unpatch', phone: 'aa' }) },
            steps('Zoom', 'aaDpi', ' dpi'),
            check('Abbiegekarte des Telefons ausblenden', 'aaHideCard'),
        ];
        if (m.restartPending) items.push({ kind: 'button', label: 'Headunit neu starten', sub: 'Eine Änderung wartet auf den Neustart', act: () => cmd({ cmd: 'restart' }) });
        return { title: 'Maps on cluster', items };
    }
    function current() {
        if (view === 'menu') return { title: 'Menü', items: menuItems(), top: true };
        if (view === 'apps') return { title: 'Apps', items: appsItems() };
        if (view === 'lc') return lcItems();
        if (view === 'maps') return mapsItems();
        return { title: stubTitle, items: [{ kind: 'info', label: 'Im Emulator nicht nachgebildet.' }, { kind: 'info', label: 'Zurück mit ⟵ (Backspace).' }] };
    }
    const focusable = (it) => it.kind !== 'info' && it.kind !== 'head' && !it.off;
    const viewKey = () => (view === 'lc' ? 'lc:' + (hmiState.stack[hmiState.stack.length - 1] || '') : view);

    /* ---------------- render ---------------- */
    function itemEl(it, focused) {
        if (it.kind === 'head') { const h = el('div', 'idr-item info'); h.style.height = '64px'; h.style.color = '#7f93ad'; h.style.fontSize = '26px'; h.textContent = it.label.toUpperCase(); return h; }
        const d = el('div', 'idr-item' + (focused ? ' focus' : '') + (it.off ? ' off' : '') + (it.kind === 'info' ? ' info' : ''));
        if (it.icon || it.iconImg) {
            const ic = el('div', 'ico');
            if (it.iconImg) { const im = el('img'); im.src = it.iconImg; im.onerror = () => { ic.textContent = '◎'; im.remove(); }; ic.appendChild(im); } else ic.textContent = it.icon;
            d.appendChild(ic);
        }
        if (it.kind === 'check') d.appendChild(el('div', 'idr-box' + (it.on ? ' on' : ''), it.on ? '✓' : ''));
        const tx = el('div', 'tx'); tx.appendChild(el('div', 'l1', it.label || ' '));
        if (it.sub) tx.appendChild(el('div', 'l2', it.sub));
        d.appendChild(tx);
        if (it.right) d.appendChild(el('div', 'rt', it.right));
        if (it.kind === 'nav' || it.kind === 'drop') d.appendChild(el('div', 'chev', '›'));
        return d;
    }
    function render() {
        if (!root) return;
        if (popup && popup.focus === undefined) popup.focus = Math.max(0, popup.sel);   // the list opens on the chosen row
        const cur = current();
        const key = viewKey();
        const items = cur.items;
        let fi = focusIdx[key];
        if (fi === undefined || fi >= items.length || !focusable(items[fi])) { fi = items.findIndex(focusable); focusIdx[key] = fi; }
        root.innerHTML = '';
        const bar = el('div', 'idr-bar');
        const now = clock();
        bar.innerHTML = '<span>' + (view === 'menu' ? '' : '⟵ ') + escapeHtml(cur.title) + '</span><span><b>' +
            String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + '</b> &nbsp; 4,5 °C</span>';
        root.appendChild(bar);
        const body = el('div', 'idr-body'); root.appendChild(body);
        const col = el('div', 'idr-col'); body.appendChild(col);
        const t = el('div', 'idr-title'); t.textContent = cur.title; col.appendChild(t);
        const list = el('div', 'idr-list'); col.appendChild(list);
        const scroll = el('div', 'idr-scroll'); list.appendChild(scroll);
        let y = 0, fy = 0;
        items.forEach((it, i) => {
            const e = itemEl(it, i === fi && !popup);
            e.onclick = () => { if (!focusable(it)) return; focusIdx[key] = i; popup = null; it.act(); render(); };
            if (i === fi) fy = y;
            y += it.kind === 'head' ? 64 : 92;
            scroll.appendChild(e);
        });
        const viewH = 560;
        const top = Math.max(0, Math.min(Math.max(0, y - viewH), fy - viewH / 2 + 46));
        scroll.style.top = (-top) + 'px';
        if (y > viewH) {
            const sb = el('div', 'idr-scrollbar'), th = el('i');
            th.style.height = (viewH / y * 100) + '%'; th.style.top = (top / y * 100) + '%';
            sb.appendChild(th); list.appendChild(sb);
        }
        // right side: what the focused entry is about
        const side = el('div', 'idr-side'); body.appendChild(side);
        const f = items[fi];
        if (view === 'menu') {
            side.innerHTML = '<div class="big">' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + '</div>' +
                '<h4>' + now.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' }) + '</h4>' +
                '<p>LiveCockpit-Emulator. Drehen: ↑ ↓ oder Mausrad · Drücken: Enter · Zurück: Backspace · Menü: H</p>';
        } else if (f) {
            side.innerHTML = '<h4>' + escapeHtml(f.label || '') + '</h4>' + (f.right ? '<p>Gewählt: <b style="color:#fff">' + escapeHtml(f.right) + '</b></p>' : '') +
                (f.sub ? '<p>' + escapeHtml(f.sub) + '</p>' : '') +
                (view === 'lc' ? '<p style="font-size:22px;color:#5f738c">RHMI-Bildschirm ' + escapeHtml(hmiState.stack[hmiState.stack.length - 1] || '') + ' · so wie im Auto</p>' : '');
        }
        if (popup) {
            const p = el('div', 'idr-pop');
            p.appendChild(el('div', 'hd', popup.title));
            const pl = el('div'); pl.style.maxHeight = '520px'; pl.style.overflow = 'hidden'; pl.style.position = 'relative';
            const inner = el('div'); inner.style.position = 'relative';
            popup.rows.forEach((r, i) => {
                const e = el('div', 'idr-item' + (i === popup.focus ? ' focus' : ''));
                e.style.height = '80px';
                e.appendChild(el('div', 'idr-radio' + (i === popup.sel ? ' on' : '')));
                e.appendChild(el('div', 'tx', r));
                e.onclick = () => { const cb = popup.onPick; popup = null; cb(i); render(); };
                inner.appendChild(e);
            });
            const ptop = Math.max(0, Math.min(popup.rows.length * 80 - 520, popup.focus * 80 - 220));
            inner.style.top = (-Math.max(0, ptop)) + 'px';
            pl.appendChild(inner); p.appendChild(pl); root.appendChild(p);
        }
    }
    function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

    /* ---------------- controller ---------------- */
    function turn(d) {
        if (popup) { popup.focus = Math.max(0, Math.min(popup.rows.length - 1, popup.focus + d)); render(); return; }
        const items = current().items, key = viewKey();
        let i = focusIdx[key] === undefined ? -1 : focusIdx[key];
        for (let n = 0; n < items.length; n++) {
            const j = i + d;
            if (j < 0 || j >= items.length) break;
            i = j;
            if (focusable(items[i])) { focusIdx[key] = i; break; }
        }
        render();
    }
    function press() {
        if (popup) { const cb = popup.onPick, i = popup.focus; popup = null; cb(i); render(); return; }
        const items = current().items, it = items[focusIdx[viewKey()]];
        if (it && focusable(it)) { it.act(); render(); }
    }
    function back() {
        if (popup) { popup = null; render(); return; }
        if (view === 'lc') { post('/hmi', { a: 'back' }); if (hmiState.stack.length <= 1) { view = 'apps'; render(); } return; }
        if (view === 'maps') view = 'apps';
        else if (view === 'stub') view = stubTitle === 'Protokolle' ? 'maps' : 'menu';
        else if (view === 'apps') view = 'menu';
        render();
    }
    function menuKey() { popup = null; if (view === 'lc') post('/hmi', { a: 'home' }); view = 'menu'; render(); }

    /* ---------------- public ---------------- */
    window.IDrive = {
        mount(container, opts) {
            host = container; hooks = opts || {};
            root = el('div', 'idr'); host.appendChild(root);
            const fit = () => { const s = host.clientWidth / W; root.style.transform = 'scale(' + s + ')'; host.style.height = (H * s) + 'px'; };
            new ResizeObserver(fit).observe(host); fit();
            host.tabIndex = 0;
            host.addEventListener('keydown', (e) => {
                const k = e.key;
                if (k === 'ArrowDown' || k === 'ArrowRight') turn(1);
                else if (k === 'ArrowUp' || k === 'ArrowLeft') turn(-1);
                else if (k === 'Enter' || k === ' ') press();
                else if (k === 'Backspace' || k === 'Escape') back();
                else if (k === 'Home' || k === 'h' || k === 'H') menuKey();
                else return;
                e.preventDefault();
            });
            host.addEventListener('wheel', (e) => { e.preventDefault(); turn(e.deltaY > 0 ? 1 : -1); }, { passive: false });
            fetch('/hmi?lang=de_DE').then((r) => r.json()).then((d) => {
                if (d.error) return;
                rhmi = d; byName = {};
                Object.values(d.containers).forEach((c) => { if (c.type === 'state') byName[c.name] = c; });
                render();
            });
            setInterval(render, 15000);
            render();
        },
        turn, press, back, menu: menuKey,
        onHmi(m) {
            hmiState = { stack: m.stack || [], comps: m.comps || {} };
            if (view === 'lc' && !hmiState.stack.length) view = 'apps';
            if (popup && view === 'lc') return;   // keep an open list; the next change redraws
            render();
        },
        onMaps(m) { mapsState = m; if (!popup) render(); },
        refresh() { if (!popup) render(); },
    };
}());

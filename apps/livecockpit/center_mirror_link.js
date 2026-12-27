'use strict';
/*
 * center_mirror_link.js - Google Maps' satellite view in the cluster, LiveCockpit's side of it.
 *
 * The phone draws no satellite picture for the cluster, only for the centre screen. The FullView companion's service
 * (tools/cockpit-fullview/files/center_mirror.js) can show a piece of the centre screen's CarPlay picture in the place
 * of the phone's cluster map. LiveCockpit asks for it in REQUEST once a second; without a fresh request that service
 * does nothing. How it goes comes back in STATUS, which is there only while the service runs.
 */
const fs = require('fs');

const REQUEST = process.env.COCKPIT_CENTER_REQUEST || '/dev/shm/cockpit-center.json';
const STATUS = process.env.COCKPIT_CENTER_STATUS || '/run/cockpit-fullview-center/status.json';
const WRITE_MS = 1000;       // the service takes a request older than 3.5 s as none
const READ_MS = 500;
const MODES = ['auto', 'on'];

// Menu text for the service's state; the reasons are gate()'s in center_mirror.js
const REASON_TEXT = {
    '': 'Shown in the cluster',
    off: 'Off',
    absent: 'Service not running - restart the head unit once',
    idle: 'Only with the large map (FullView) and a connected phone',
    no_renderer: 'Waiting for the cluster display',
    old_renderer: 'Needs our newer cluster-render',
    no_host: 'Only with the large map (FullView) and a connected phone',
    hud_map: 'Not together with the map in the HUD',
    reverse: 'Paused: reverse gear',
    camera: 'Paused: camera picture',
    no_compositor: 'Centre screen not readable',
    no_carplay: 'CarPlay is not in front on the centre screen',
    grabber: 'Centre screen could not be read',
    refused: 'The cluster display refused the picture',
    looking: 'Looking for the satellite view',
    not_satellite: 'Normal map: the satellite view is off on the centre screen',
    starting: 'Starting...',
};

class CenterMirrorLink {
    constructor(opts) {
        const o = opts || {};
        this.requestPath = o.requestPath || REQUEST;
        this.statusPath = o.statusPath || STATUS;
        this.status = null;      // the service's status.json, null without the service
        this.mode = 'off';       // asked for now
        this.chosen = false;     // switched on in the menu
        this._written = '';
        this._writtenAt = -Infinity;
        this._readAt = -Infinity;
    }

    // want: { mode, possible, dx, dy, reverse, front }; mode 'off' (or anything unknown) or possible false (no place for
    // the picture now) takes the request away
    request(want, nowMs) {
        this.chosen = Boolean(want && MODES.indexOf(want.mode) >= 0);
        this.mode = this.chosen && want.possible !== false ? want.mode : 'off';
        if (this.mode === 'off') {
            this.clear();
            return;
        }
        const off = (v) => Math.round(Number(v)) || 0;
        const text = JSON.stringify({
            mode: this.mode, dx: off(want.dx), dy: off(want.dy), reverse: want.reverse === true, front: want.front !== false,
        });
        if (text === this._written && nowMs >= this._writtenAt && nowMs - this._writtenAt < WRITE_MS) return;
        this._written = text;
        this._writtenAt = nowMs;
        try {
            const tmp = this.requestPath + '.tmp';
            fs.writeFileSync(tmp, text + '\n', { mode: 0o644 });
            try { fs.chmodSync(tmp, 0o644); } catch (e) { /* windows */ }   // the service is another user
            fs.renameSync(tmp, this.requestPath);
        } catch (e) { /* no /dev/shm here (tests on Windows) */ }
    }

    clear() {
        if (this._written === '') return;
        this._written = '';
        try { fs.unlinkSync(this.requestPath); } catch (e) { /* gone */ }
    }

    poll(nowMs) {
        if (nowMs >= this._readAt && nowMs - this._readAt < READ_MS) return this.status;
        this._readAt = nowMs;
        try {
            const st = JSON.parse(fs.readFileSync(this.statusPath, 'utf8'));
            this.status = st && typeof st === 'object' ? st : null;
        } catch (e) { this.status = null; }
        return this.status;
    }

    // the centre picture is in the cluster: the phone's own map is there too, behind it
    get shown() { return this.mode !== 'off' && Boolean(this.status && this.status.state === 'shown'); }

    // For the menu row, in English: { text, last, fps }. The menu is BMW's, so CarPlay is never in front while it is
    // open: last says how it went when it was ('' when it never was).
    describe() {
        const st = this.status;
        const say = (text, fps) => ({ text, last: '', fps: fps || 0 });
        if (!this.chosen) return say(REASON_TEXT.off);
        if (!st) return say(REASON_TEXT.absent);
        if (this.mode === 'off') return say(REASON_TEXT.idle);
        const why = String(st.reason || '');
        if (why === 'off') return say(REASON_TEXT.starting);
        const d = say(REASON_TEXT[why] || why, why ? 0 : st.fps);
        if (why === 'no_carplay' && st.last) {
            d.last = REASON_TEXT[st.last === 'shown' ? '' : st.last] || '';
            d.fps = st.last === 'shown' ? st.last_fps : 0;
        }
        return d;
    }
}

module.exports = { CenterMirrorLink, REASON_TEXT };

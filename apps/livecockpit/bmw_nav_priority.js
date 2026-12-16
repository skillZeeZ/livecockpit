'use strict';
/*
 * bmw_nav_priority.js - "BMW navigation first": while a route runs in the car's own (BMW) navigation,
 * the phone's map leaves the instrument cluster, so the KOMBI shows BMW's map again; when the route
 * ends, the phone map comes back.
 *
 * No CarPlay restart: this does not touch the CarPlay patch (cluster_map.js does, which reconnects the
 * phone). It uses waze-on-cluster's live switch on its render control socket, {"cmd":"cluster","on":"0"|"1"}
 * - the same as the Maps-on-cluster app's "Show on" - which stops / resumes drawing the phone's stream on
 * the cluster at once; the slot then shows the cluster's own content. The render keeps decoding the
 * stream meanwhile, so the map is back immediately.
 *
 * The socket has one owner at a time (the Maps-on-cluster app holds it only while its page is open): we
 * connect, send, and close; "busy" or no socket is retried later. Whether WE switched the map off is kept
 * in a small file, so an app restart in the middle of a route puts the map back when the route is over.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');

const SOCK = process.env.WOC_CTL_SOCK || '/dev/shm/waze-on-cluster/ctl.sock';
const STATE_FILE = 'bmw-nav-priority.json';
const ON_AFTER_MS = 3000;      // BMW route seen this long -> phone map off
const OFF_AFTER_MS = 15000;    // no BMW route this long -> phone map back (rerouting gaps)
const RETRY_MS = 10000;
const REPLY_MS = 3000;

class BmwNavPriority {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info() {}, warn() {} };
        this.sock = o.sock || SOCK;
        this.file = o.dataDir ? path.join(o.dataDir, STATE_FILE) : null;
        this.onAfterMs = typeof o.onAfterMs === 'number' ? o.onAfterMs : ON_AFTER_MS;
        this.offAfterMs = typeof o.offAfterMs === 'number' ? o.offAfterMs : OFF_AFTER_MS;
        this.retryMs = typeof o.retryMs === 'number' ? o.retryMs : RETRY_MS;
        this.connect = o.connect || ((p) => net.createConnection(p));
        this.yielding = false;     // the phone map is (to be) off because of a BMW route
        this.mapOffByUs = this._readFlag();
        this._routeSince = 0;
        this._noRouteSince = 0;
        this._busy = false;
        this._nextTry = 0;
        this.state = 'idle';       // idle | sending | done | failed
        this.reason = '';
    }

    _readFlag() {
        try { return JSON.parse(fs.readFileSync(this.file, 'utf8')).off === true; } catch (e) { return false; }
    }

    _writeFlag(off) {
        if (!this.file) return;
        try { fs.writeFileSync(this.file, JSON.stringify({ off })); } catch (e) { /* read-only */ }
    }

    /*
     * Called every tick. enabled: the setting; bmwRoute: a route is running in the BMW navigation.
     * Returns true while the phone map should stay off the cluster (the renderer releases its layout).
     */
    update(now, enabled, bmwRoute) {
        if (enabled && bmwRoute) {
            if (!this._routeSince) this._routeSince = now;
            this._noRouteSince = 0;
            if (!this.yielding && now - this._routeSince >= this.onAfterMs) {
                this.yielding = true;
                this.log.info('BMW navigation first: route in the BMW navigation - phone map off the cluster');
            }
        } else {
            this._routeSince = 0;
            if (!this._noRouteSince) this._noRouteSince = now;
            // switched off in the settings: back at once; route over: after the rerouting grace
            if (this.yielding && (!enabled || now - this._noRouteSince >= this.offAfterMs)) {
                this.yielding = false;
                this.log.info('BMW navigation first: ' + (enabled ? 'route over' : 'turned off') + ' - phone map back on the cluster');
            }
        }
        const wantOff = this.yielding;
        if (wantOff !== this.mapOffByUs && !this._busy && now >= this._nextTry) this._send(wantOff, now);
        return this.yielding;
    }

    _send(off, now) {
        this._busy = true;
        this.state = 'sending';
        let done = false;
        let buf = '';
        const finish = (ok, why) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { s.destroy(); } catch (e) { /* closed */ }
            this._busy = false;
            if (ok) {
                this.mapOffByUs = off;
                this._writeFlag(off);
                this.state = 'done';
                this.reason = '';
                this.log.info('BMW navigation first: cluster map ' + (off ? 'off' : 'on'));
            } else {
                this.state = 'failed';
                this.reason = why;
                this._nextTry = now + this.retryMs;
                this.log.warn('BMW navigation first: could not switch the cluster map ' + (off ? 'off' : 'on') + ': ' + why);
            }
        };
        let s;
        try { s = this.connect(this.sock); } catch (e) { this._busy = false; this._nextTry = now + this.retryMs; this.state = 'failed'; this.reason = String(e.message || e); return; }
        const timer = setTimeout(() => finish(true, ''), REPLY_MS);   // no refusal in time: taken (status replies vary)
        if (timer && typeof timer.unref === 'function') timer.unref();
        s.on('error', (e) => finish(false, e && e.code ? e.code : String(e)));
        s.on('connect', () => { try { s.write(JSON.stringify({ cmd: 'cluster', on: off ? '0' : '1' }) + '\n'); } catch (e) { finish(false, String(e)); } });
        s.on('data', (d) => {
            buf += String(d);
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let m = null;
                try { m = JSON.parse(line); } catch (e) { continue; }
                // a second connection gets {"ev":"status","state":"error","reason":"busy"} and is closed
                if (m && m.reason === 'busy') { finish(false, 'busy (Maps on cluster open)'); return; }
                if (m && m.ev === 'status' && m.cluster !== undefined && Number(m.cluster) === (off ? 0 : 1)) { finish(true, ''); return; }
            }
        });
        s.on('close', () => { if (!done) finish(buf.indexOf('busy') < 0, 'closed'); });
    }

    status() { return { yielding: this.yielding, mapOffByUs: this.mapOffByUs, state: this.state, reason: this.reason }; }
}

module.exports = { BmwNavPriority, STATE_FILE, SOCK };

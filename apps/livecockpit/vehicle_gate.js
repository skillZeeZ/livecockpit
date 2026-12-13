'use strict';
/*
 * vehicle_gate.js - LiveCockpit vehicle approval (controlled rollout).
 *
 * LiveCockpit only draws on cars whose approval code is on a signed allowlist.
 *
 *   approval code  = first 12 hex digits of SHA-256('livecockpit-vin-v1:' + VIN), shown as XXXX-XXXX-XXXX.
 *                    The VIN itself is never stored, logged or sent anywhere.
 *   VIN            = read-only UDS 22 F1 90 through the app's ReadOnlyDiag link (no writes, no sessions).
 *   allowlist      = { payload: base64(JSON), sig: base64(DER ECDSA P-256 / SHA-256 over the payload bytes) }
 *                    payload JSON: { app: 'livecockpit', v: 1, seq: <int>, issued: <ISO>, vehicles: [{ code, label }] }
 *                    Verified with the public key in gate_key.js (Node 8 has ECDSA, not Ed25519).
 *   sources        = the list bundled in the package (gate_allowlist.js), the last good list cached in the app's
 *                    data folder, and the online list (GitHub release asset, raw file as a fallback).
 *   anti-rollback  = a list is only taken when its seq is >= the one in use, so an old list that still names a
 *                    revoked car cannot be replayed.
 *
 * Offline: the cached list keeps an approved car running without internet; a new car needs one online check.
 * This is rollout control, not copy protection: the source is GPL-3.0 and public.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CODE_PREFIX = 'livecockpit-vin-v1:';
const CODE_LEN = 12;
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
// Units asked for the VIN (22 F1 90), in order: BDC/FEM body domain, gateway, DME, head unit, SME.
const VIN_ECUS = [0x40, 0x10, 0x12, 0x63, 0x07];
const VIN_RETRY_MS = 10000;
const FETCH_FIRST_MS = 15000;
// When the car is not yet approved (fresh install, nothing cached or bundled), fetch the allowlist
// almost at once instead of after FETCH_FIRST_MS, so the first approval - and the first frame - is
// not held back by ~15 s. An already-approved car keeps the relaxed first delay (it draws from cache).
const FETCH_FIRST_UNAPPROVED_MS = 1200;
const FETCH_EVERY_MS = 6 * 3600 * 1000;
const FETCH_RETRY_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;
const MAX_LIST_BYTES = 256 * 1024;
const STATE_FILE = 'vehicle-gate.json';

function codeFromVin(vin) {
    const v = String(vin || '').trim().toUpperCase();
    if (!VIN_RE.test(v)) return null;
    return crypto.createHash('sha256').update(CODE_PREFIX + v, 'utf8').digest('hex').slice(0, CODE_LEN).toUpperCase();
}

function normalizeCode(code) {
    const c = String(code || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    return c.length === CODE_LEN ? c : null;
}

function formatCode(code) {
    const c = normalizeCode(code);
    return c ? c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8, 12) : '----';
}

/** A signed list -> its payload object, or null when the signature or the shape is wrong. */
function verifySignedList(signed, publicKeyPem) {
    try {
        if (!signed || typeof signed.payload !== 'string' || typeof signed.sig !== 'string' || !publicKeyPem) return null;
        const payloadBuf = Buffer.from(signed.payload, 'base64');
        const sigBuf = Buffer.from(signed.sig, 'base64');
        if (!payloadBuf.length || !sigBuf.length) return null;
        const ok = crypto.createVerify('SHA256').update(payloadBuf).verify(publicKeyPem, sigBuf);
        if (!ok) return null;
        const p = JSON.parse(payloadBuf.toString('utf8'));
        if (!p || p.app !== 'livecockpit' || p.v !== 1 || !Number.isInteger(p.seq) || p.seq < 0 || !Array.isArray(p.vehicles)) return null;
        const codes = new Set();
        p.vehicles.forEach((x) => { const c = normalizeCode(x && x.code); if (c) codes.add(c); });
        return { seq: p.seq, issued: String(p.issued || ''), codes, count: codes.size };
    } catch (e) {
        return null;
    }
}

/** HTTPS GET with redirects (GitHub release assets redirect), a size cap and a timeout. */
function httpsGetJson(url, opts) {
    const https = require('https');
    const insecure = Boolean(opts && opts.insecure);
    return new Promise((resolve, reject) => {
        let hops = 0;
        const go = (u) => {
            // Node 8 (the car) has only https.get(options, cb); https.get(url, options, cb) came with Node 10.9.
            const reqOpts = Object.assign({}, require('url').parse(u), {
                headers: { 'User-Agent': 'livecockpit', Accept: 'application/json, application/octet-stream' },
                rejectUnauthorized: !insecure,
            });
            if (opts && typeof opts.lookup === 'function') reqOpts.lookup = opts.lookup;
            const req = https.get(reqOpts, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) {
                    hops++;
                    res.resume();
                    go(require('url').resolve(u, res.headers.location));
                    return;
                }
                if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
                const chunks = [];
                let size = 0;
                res.on('data', (c) => {
                    size += c.length;
                    if (size > MAX_LIST_BYTES) { req.abort(); reject(new Error('list too large')); return; }
                    chunks.push(c);
                });
                res.on('end', () => {
                    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
                });
            });
            req.setTimeout(FETCH_TIMEOUT_MS, () => { req.abort(); reject(new Error('timeout')); });
            req.on('error', reject);
        };
        go(url);
    });
}

/**
 * mgu-uplink (robertnisipeanu/mgu-store) routes only allowed app uids to the internet and leaves the unit's
 * resolver alone: an app resolves names through the lease's DNS servers, written to <dataDir>/uplink.json
 * ({interface, ip, prefix, router, dns[], ...}, present only while online). Returns a net `lookup` function
 * for those servers, or null when there is no lease (offline, or mgu-uplink not installed).
 */
function uplinkLookup(dataDir) {
    if (!dataDir) return null;
    let lease = null;
    try { lease = JSON.parse(fs.readFileSync(path.join(dataDir, 'uplink.json'), 'utf8')); } catch (e) { return null; }
    const servers = (lease && Array.isArray(lease.dns) ? lease.dns : []).filter((s) => /^[0-9a-fA-F:.]+$/.test(String(s)));
    if (!servers.length) return null;
    const dns = require('dns');
    const resolver = new dns.Resolver();
    resolver.setServers(servers);
    return (hostname, options, cb) => {
        if (typeof options === 'function') { cb = options; options = {}; }
        resolver.resolve4(hostname, (err, addrs) => {
            if (err || !addrs || !addrs.length) { cb(err || new Error('no address for ' + hostname)); return; }
            if (options && options.all) { cb(null, addrs.map((a) => ({ address: a, family: 4 }))); return; }
            cb(null, addrs[0], 4);
        });
    };
}

class VehicleGate {
    /**
     * opts: { log, dataDir, publicKeyPem, urls: [..], bundled: signedList|null, linkOf: () => diagLink,
     *         fetchJson(url, {insecure}) -> Promise, now(), setTimeout, clearTimeout, bypass: bool }
     */
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info() {}, warn() {} };
        this.dataDir = o.dataDir || null;
        this.file = o.dataDir ? path.join(o.dataDir, STATE_FILE) : null;
        this.lookupOf = typeof o.lookupOf === 'function' ? o.lookupOf : uplinkLookup;
        this.publicKeyPem = o.publicKeyPem || '';
        this.urls = Array.isArray(o.urls) ? o.urls.slice() : [];
        this.linkOf = typeof o.linkOf === 'function' ? o.linkOf : () => null;
        this.fetchJson = o.fetchJson || httpsGetJson;
        this.now = o.now || Date.now;
        this._setTimeout = o.setTimeout || setTimeout;
        this._clearTimeout = o.clearTimeout || clearTimeout;
        this.bypass = Boolean(o.bypass);
        this.code = null;            // this car's approval code (from the VIN, or cached until the VIN is read)
        this.vinRead = false;        // the code came from a VIN read in this run
        this.list = null;            // { seq, issued, codes, count, signed, source }
        this.lastFetchAt = 0;
        this.lastFetchOk = null;
        this.lastError = '';
        this.onChange = null;
        this._timers = [];
        this._stopped = false;
        this._loadCache();
        if (o.bundled) this._adopt(o.bundled, 'package');
    }

    /** 'approved' | 'blocked' | 'checking' (no code or no list yet) | 'bypass' */
    get state() {
        if (this.bypass) return 'bypass';
        if (!this.code || !this.list) return 'checking';
        return this.list.codes.has(this.code) ? 'approved' : 'blocked';
    }

    isApproved() {
        const s = this.state;
        return s === 'approved' || s === 'bypass';
    }

    status() {
        return {
            state: this.state,
            code: this.code ? formatCode(this.code) : null,
            vinRead: this.vinRead,
            seq: this.list ? this.list.seq : null,
            listSource: this.list ? this.list.source : null,
            approvedCount: this.list ? this.list.count : 0,
            lastFetchAt: this.lastFetchAt,
            lastFetchOk: this.lastFetchOk,
            lastError: this.lastError,
        };
    }

    start() {
        if (this.bypass) { this.log.info('vehicle gate: bypassed (development)'); return; }
        this._readVinLoop();
        this._schedule(() => this.refresh(), this.isApproved() ? FETCH_FIRST_MS : FETCH_FIRST_UNAPPROVED_MS);
    }

    stop() {
        this._stopped = true;
        this._timers.forEach((t) => { try { this._clearTimeout(t); } catch (e) { /* ignore */ } });
        this._timers = [];
    }

    _schedule(fn, ms) {
        if (this._stopped) return;
        const t = this._setTimeout(() => {
            this._timers = this._timers.filter((x) => x !== t);
            fn();
        }, ms);
        if (t && typeof t.unref === 'function') t.unref();
        this._timers.push(t);
    }

    _emit() {
        if (typeof this.onChange === 'function') {
            try { this.onChange(this.status()); } catch (e) { /* ignore */ }
        }
    }

    _loadCache() {
        if (!this.file) return;
        try {
            const st = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (st && normalizeCode(st.code)) this.code = normalizeCode(st.code);
            if (st && st.list) this._adopt(st.list, 'cache', true);
        } catch (e) { /* first start */ }
    }

    _saveCache() {
        if (!this.file) return;
        try {
            const body = JSON.stringify({ code: this.code, list: this.list ? this.list.signed : null, savedAt: new Date(this.now()).toISOString() });
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, body);
            fs.renameSync(tmp, this.file);
        } catch (e) {
            this.log.warn('vehicle gate: cache not saved: ' + (e.message || e));
        }
    }

    /** Take a signed list when it verifies and is not older than the one in use. Returns true when taken. */
    _adopt(signed, source, quiet) {
        const v = verifySignedList(signed, this.publicKeyPem);
        if (!v) {
            if (!quiet) this.log.warn('vehicle gate: ' + source + ' list rejected (signature or format)');
            return false;
        }
        if (this.list && v.seq < this.list.seq) {
            if (!quiet) this.log.warn('vehicle gate: ' + source + ' list seq ' + v.seq + ' is older than ' + this.list.seq + ', ignored');
            return false;
        }
        const before = this.state;
        v.signed = { payload: signed.payload, sig: signed.sig };
        v.source = source;
        this.list = v;
        if (!quiet) this.log.info('vehicle gate: list seq ' + v.seq + ' from ' + source + ' (' + v.count + ' vehicles)');
        if (before !== this.state) this.log.info('vehicle gate: ' + before + ' -> ' + this.state);
        return true;
    }

    async _readVin() {
        let link = null;
        try { link = this.linkOf(); } catch (e) { link = null; }
        if (!link || typeof link.physical !== 'function' || link.available === false) return null;
        const accept = (u) => u && u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x90;
        for (let i = 0; i < VIN_ECUS.length; i++) {
            let u = null;
            try { u = await link.physical(VIN_ECUS[i], 0x22, [0xF1, 0x90], 800, accept); } catch (e) { u = null; }
            if (!u || u[0] !== 0x62 || u.length < 3 + 17) continue;
            const vin = String.fromCharCode.apply(null, Array.prototype.slice.call(u, 3, 20)).toUpperCase();
            if (VIN_RE.test(vin)) return vin;
        }
        return null;
    }

    _readVinLoop() {
        if (this._stopped) return;
        this._readVin().then((vin) => {
            if (!vin) { this._schedule(() => this._readVinLoop(), VIN_RETRY_MS); return; }
            const code = codeFromVin(vin);
            const before = this.state;
            const changed = code !== this.code;
            this.code = code;
            this.vinRead = true;
            this.log.info('vehicle gate: approval code ' + formatCode(code) + ' (' + this.state + ')');
            if (changed) this._saveCache();
            if (before !== this.state || changed) this._emit();
        }, () => this._schedule(() => this._readVinLoop(), VIN_RETRY_MS));
    }

    /** Fetch the online list (each URL strict TLS first, then without the old car's CA store). */
    async refresh() {
        if (this._stopped || this.bypass) return false;
        this.lastFetchAt = this.now();
        let taken = false;
        let gotAny = false;
        let err = '';
        const lookup = this.lookupOf(this.dataDir);
        if (!lookup && this.dataDir) err = 'no uplink (offline)';
        for (let i = 0; i < this.urls.length && !gotAny && (lookup || !this.dataDir); i++) {
            for (const insecure of [false, true]) {
                try {
                    const signed = await this.fetchJson(this.urls[i], { insecure, lookup: lookup || undefined });
                    gotAny = true;
                    const before = this.state;
                    taken = this._adopt(signed, 'online');
                    if (taken) this._saveCache();
                    if (before !== this.state) this._emit();
                    break;
                } catch (e) {
                    err = (e && e.message) || String(e);
                }
            }
        }
        this.lastFetchOk = gotAny;
        this.lastError = gotAny ? '' : err;
        if (!gotAny) this.log.warn('vehicle gate: online list not reachable (' + err + ')');
        this._schedule(() => this.refresh(), gotAny ? FETCH_EVERY_MS : FETCH_RETRY_MS);
        this._emit();
        return taken;
    }
}

module.exports = { VehicleGate, uplinkLookup, codeFromVin, normalizeCode, formatCode, verifySignedList, httpsGetJson, VIN_ECUS, STATE_FILE };

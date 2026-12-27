#!/usr/bin/env node
'use strict';
/*
 * Adds a car's personal LiveCockpit source (its catalog address) to the car's MGU Store over SSH,
 * so nobody has to type the address on the iDrive.
 *
 *   node tools/gate/add-source.js <CODE | VIN> [--host 169.254.68.60] [--identity <key>] [--print]
 *
 * It works out the catalog address as gate.js catalog-url does (needs the pepper: env CATALOG_PEPPER
 * or ~/livecockpit-private/catalog-pepper.txt), then runs a small Node script on the head unit as
 * root. That script reads the MGU updater's secret from the Store's data folder
 * (<oap>/oap_<uid>/data/updater-secret, written at each updater start) and sends
 * {"op":"source-add","type":"https","url":...} to /dev/shm/mgu-updater/updater.sock - the request the
 * Store's own "Add source" sends (mgu-store native/mgu-updater/README.md, "The socket"). The updater
 * then reads the source, so LiveCockpit shows up in the Store right away.
 * Then it removes other sources that list LiveCockpit's packages (e.g. robertnisipeanu/idrive-apps), so they stay installable
 * and removable in the Store (see ON_CAR).
 *
 * install: installs LiveCockpit from the laptop, no internet needed on the car (as mgu-store's first-install --from does):
 *   node tools/gate/add-source.js install <CODE | VIN | catalog URL> --host <MGU IP> --identity <key> [--all] [--check] [--download] [--offline]
 * fetches the car's catalog and the packages of livecockpit and robertn_waze_cluster (Maps on cluster) and what they require (--all: every component) into
 * ~/livecockpit-pakete/<key>/ (sha256 checked; --download: only that, --offline: only from there), copies them over
 * SSH to /var/opt/lc-install-<rand>/ and installs each with the Store's deploy tool
 * (mgu-deploy.sh install --skip-older, tools --other-source as the updater does), requirements first, then adds the source
 * so the Store offers updates once the car is online. --check: the deploy tool's check only.
 * --neustart (or --reboot): reboot the head unit at the end, after a successful install; without it a console asks (j/n).
 *
 * --print: only print the address and a command to paste into an SSH session on the car.
 * Adding a source that is already there is harmless (the updater answers with its state).
 */
const childProcess = require('child_process');
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
// only for a code or VIN (inside the repo); with a catalog URL this file runs on its own, e.g. downloaded onto a laptop
const repoModule = (...rel) => require(path.join(ROOT, ...rel));
const fmtCode = (code) => { const c = String(code || '').toUpperCase().replace(/[^0-9A-F]/g, ''); return c.length === 12 ? c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8) : '----'; };
const REPO = process.env.LIVECOCKPIT_REPO || 'skillZeeZ/livecockpit';
const PRIVATE_DIR = process.env.LIVECOCKPIT_PRIVATE || path.join(os.homedir(), 'livecockpit-private');
const DEFAULT_KEY = 'C:/Users/Abdu/Desktop/MGU-SSH/data/assets/05_SSH_ROOT_KEY.pem';

/* Runs on the head unit (its Node), last argument = the catalog address. Old-Node safe.
 * Adds the source, then waits until the Store has read its sources and removes every other source (never the built-in one)
 * that lists one of LiveCockpit's packages (SHARED, plus what the car's own source lists), e.g. robertnisipeanu/idrive-apps:
 * what add-source install put on the car has no origin in the Store, and the Store adopts such a package only when a single
 * source lists its title; with two, every row of it stays "already installed" and it cannot be removed (mgu-updater README, "Ids").
 * Removing a source leaves what it installed on the car. Installed from it via the Store (that source is its origin) stays blocked:
 * the script names those rows. */
const ON_CAR = [
    "var fs = require('fs'), net = require('net'), url = process.argv[process.argv.length - 1], OAP = '/var/opt/public/oap', SOCK = '/dev/shm/mgu-updater/updater.sock', secret = '';",
    "var SHARED = ['livecockpit', 'cockpit-fullview', 'cluster-render', 'waze-on-cluster', 'robertn_waze_cluster'];",
    "if (process.platform !== 'linux') { console.log('FEHLER: Das ist der PC, nicht das Auto. Zuerst per SSH auf die Headunit (ssh -i <Schluessel> root@<MGU-IP>), dann diese Zeile DORT einfuegen.'); process.exit(6); }",
    "if (!fs.existsSync(OAP)) { console.log('FEHLER: Das ist keine iDrive-Headunit (kein ' + OAP + '). Per SSH auf der richtigen IP (MGU IP aus dem SSH-Freischalten)?'); process.exit(6); }",
    "try { fs.readdirSync(OAP).forEach(function (d) { if (secret) return; try { secret = fs.readFileSync(OAP + '/' + d + '/data/updater-secret', 'utf8').trim(); } catch (e) {} }); } catch (e) {}",
    "if (!secret) { try { secret = fs.readFileSync('/run/mgu-updater/web-secret', 'utf8').trim(); } catch (e) {} }",
    "if (!secret) { console.log(fs.existsSync(SOCK) ? 'FEHLER: Der MGU-Store-Updater laeuft, hat dem Store aber noch keinen Schluessel gegeben (updater-secret fehlt). Headunit neu starten, dann nochmal.' : 'FEHLER: Der MGU-Store-Updater laeuft nicht. Ist der MGU Store installiert? Nach first-install die Headunit neu starten, dann nochmal.'); process.exit(2); }",
    "var n = 0;",
    "function req(o, cb) { var s = net.createConnection(SOCK), buf = '', done = false; o.rid = 'lc-add-' + (++n); if (o.op !== 'status') o.secret = secret;",
    "  var t = setTimeout(function () { if (!done) { done = true; s.destroy(); cb(new Error('der MGU Store antwortet nicht')); } }, 30000);",
    "  s.on('error', function (e) { if (!done) { done = true; clearTimeout(t); cb(e); } });",
    "  s.on('connect', function () { s.write(JSON.stringify(o) + '\\n'); });",
    "  s.on('data', function (d) { buf += d; var i; while ((i = buf.indexOf('\\n')) >= 0) { var line = buf.slice(0, i), m = null; buf = buf.slice(i + 1);",
    "    try { m = JSON.parse(line); } catch (e) { continue; } if (m && m.rid === o.rid && !done) { done = true; clearTimeout(t); s.end(); cb(null, m); } } }); }",
    "function base(r) { return r.listedId || r.installAs || String(r.id).split('@')[0]; }",
    "function mine(x) { return x && (x.url === url || x.label === url); }",
    "function robert(x) { return x && /robertnisipeanu\\/idrive-apps/i.test(String(x.url || '') + ' ' + String(x.label || '') + ' ' + String(x.repo || '')); }",
    "req({ op: 'source-add', type: 'https', url: url }, function (e, m) {",
    "  if (e) { console.log('FEHLER: ' + e.message); process.exit(4); }",
    "  if (m.type === 'error') { var why = String(m.error || 'abgelehnt'); if (!/already|exists|schon/i.test(why)) { console.log('FEHLER: ' + why); process.exit(5); } console.log('OK: die Quelle ist schon eingetragen'); }",
    "  else { var src = (m.sources || []).filter(mine)[0]; console.log('OK: Quelle eingetragen' + (src ? ' (' + src.id + ')' : '') + ' - der Store liest sie jetzt ein'); }",
    "  console.log('Pruefe andere Quellen mit denselben Paketen (warte, bis der Store die Quellen gelesen hat) ...'); cleanup(Date.now()); });",
    "function cleanup(t0) { req({ op: 'status' }, function (e, st) {",
    "  if (e || !st || !st.components) { console.log('Hinweis: Store-Status nicht lesbar - andere Quellen nicht geprueft.'); process.exit(0); }",
    "  var ours = (st.sources || []).filter(mine)[0], reading = st.busy || (st.catalog && st.catalog.checking) || (ours && ours.status === 'checking');",
    "  if (reading && Date.now() - t0 < 180000) return setTimeout(function () { cleanup(t0); }, 4000);",
    "  if (st.busy) { var rb = (st.sources || []).filter(function (s) { return !s.builtin && !mine(s) && robert(s); }); if (!rb.length) { console.log('Hinweis: der Store ist noch beschaeftigt - andere Quellen nicht geprueft; spaeter add-source nochmal ausfuehren.'); process.exit(0); } st.components = []; st.offers = []; }",
    "  var rows = st.components.concat(st.offers || []), ids = SHARED.slice();",
    "  if (ours) rows.forEach(function (r) { if (r.source === ours.id && ids.indexOf(base(r)) < 0) ids.push(base(r)); });",
    "  var bad = (st.sources || []).filter(function (s) { return !s.builtin && !s.usb && !mine(s) && (robert(s) || rows.some(function (r) { return r.source === s.id && ids.indexOf(base(r)) >= 0; })); });",
    "  (function next() { var s = bad.shift(); if (!s) return report();",
    "    req({ op: 'source-remove', id: s.id }, function (e2, r) {",
    "      if (e2 || r.type === 'error') console.log('FEHLER: Quelle ' + (s.label || s.id) + ' nicht entfernt: ' + (e2 ? e2.message : r.error));",
    "      else console.log('Quelle ' + (s.label || s.id) + ' entfernt (bot dieselben Pakete an - sonst bleiben sie im Store blockiert). Was sie installiert hat, bleibt.');",
    "      next(); }); })();",
    "  function report() { setTimeout(function () { req({ op: 'status' }, function (e3, s3) {",
    "    var left = ((s3 && s3.components) || []).filter(function (r) { return ids.indexOf(base(r)) >= 0 && r.blocked && (!ours || r.source === ours.id); });",
    "    left.forEach(function (r) { console.log('NOCH BLOCKIERT: ' + (r.title || r.id) + ' - ' + r.blocked); });",
    "    if (left.length) console.log('Diese Pakete wurden aus einer anderen Quelle installiert: im Store entfernen, dann aus der LiveCockpit-Quelle installieren.');",
    "    else console.log('OK: LiveCockpit-Pakete im Store installierbar und entfernbar.');",
    "    process.exit(0); }); }, 5000); } }); }",
].join('\n');

function pasteLine(url) {
    // the head unit's busybox shell takes at most ~1000 characters per input line (a longer paste is cut and leaves an open quote),
    // so the base64 is split into lines of 600 joined with '+ inside the double-quoted script
    const b64 = Buffer.from(ON_CAR).toString('base64').match(/.{1,600}/g).join("'+\n'");
    return `node -e "eval(Buffer.from('${b64}','base64').toString())" '${url}'`;
}

function die(msg) { process.stderr.write(msg + '\n'); process.exit(1); }

function readPepper() {
    if (process.env.CATALOG_PEPPER) return process.env.CATALOG_PEPPER.trim();
    try { return fs.readFileSync(path.join(PRIVATE_DIR, 'catalog-pepper.txt'), 'utf8').trim(); } catch (e) { return die('no CATALOG_PEPPER (env) and no ' + path.join(PRIVATE_DIR, 'catalog-pepper.txt')); }
}

/* A code, a VIN, or the catalog address itself (https://...json: no pepper needed, e.g. on a laptop without livecockpit-private). */
function catalogFor(arg) {
    if (/^https:\/\/[^\s'"]+\.json$/.test(String(arg || ''))) return { code: null, url: String(arg) };
    let gate, keys;
    try { gate = repoModule('apps', 'livecockpit', 'vehicle_gate.js'); keys = repoModule('tools', 'pages', 'catalog_keys.js'); } catch (e) {
        die('FEHLER: Code/VIN geht nur im livecockpit-Ordner - hier die Katalog-Adresse angeben (https://skillzeez.github.io/livecockpit/c/....json, steht im Buchungs-Admin).');
    }
    const isVin = String(arg || '').replace(/[^0-9A-Za-z]/g, '').length === 17;
    const code = isVin ? gate.codeFromVin(arg) : gate.normalizeCode(arg);
    if (!code) die('weder Freigabecode noch VIN noch Katalog-Adresse: ' + arg);
    return { code, url: keys.catalogUrl(REPO, keys.catalogKey(readPepper(), code)) };
}

/* The head unit's host key is neither asked about nor kept (as mgu-store's mgu-install.js): it changes with a restart, and cars
 * can share an address. Remembered, the next run on the same car ended in "REMOTE HOST IDENTIFICATION HAS CHANGED". */
const HOST_KEY_OPTS = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR'];

function sshArgs(o, remote) {
    return ['-i', o.identity, '-o', 'ConnectTimeout=8', ...HOST_KEY_OPTS, '-o', 'BatchMode=yes',
        ...(o.bind ? ['-b', o.bind] : []), 'root@' + o.host, remote];
}

/* remote: one command without double quotes or backslashes (Windows passes it through its own quoting); input goes to its stdin. */
function ssh(o, remote, input, capture) {
    const r = childProcess.spawnSync('ssh', sshArgs(o, remote), {
        input: input === undefined ? '' : input, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
        stdio: ['pipe', capture ? 'pipe' : 'inherit', 'inherit'], encoding: capture ? 'utf8' : undefined,
    });
    if (r.error) die('ssh: ' + r.error.message);
    if (r.status === 255) die('FEHLER: keine SSH-Verbindung zu root@' + o.host + ' (IP, Kabel, Schlüssel ' + o.identity + ' prüfen)');
    return { status: r.status === null ? 1 : r.status, stdout: capture ? r.stdout || '' : '' };
}

function addSource(o, url) {
    const r = ssh(o, "node - '" + url + "'", ON_CAR, true);
    process.stdout.write(r.stdout);
    return r.status;
}

/* ---- finding the head unit (when --host is not given) ----------------------------------
 * Own implementation of the usual BMW ENET route: the car's Wi-Fi hotspot first; else, on each
 * link-local (169.254.x.x) interface, the ENET gateway answers an HSFZ identification broadcast
 * (UDP 6811), and over HSFZ diagnostics (TCP 6801, tester F4 -> head unit 63) the head unit reports
 * its own address in DID 17 2A; the address counts only when SSH answers there. The last address
 * that answered is kept as a hint (also mgu-store's, when present). */
const HOTSPOT_HU = '172.16.222.97';
const HSFZ_IDENT = Buffer.from([0, 0, 0, 0, 0, 0x11]);
const LAST_FILE = path.join(os.homedir(), '.cache', 'livecockpit', 'last_hu_ip');
const MGU_STORE_LAST = path.join(os.homedir(), '.cache', 'mgu-store', 'last_hu_enet_ip');

/* resolves true when an SSH server greets at host:22 (from local when given) */
function sshAnswers(host, local, timeout) {
    return new Promise((resolve) => {
        const s = net.connect(Object.assign({ host, port: 22, timeout: timeout || 4000 }, local ? { localAddress: local } : {}));
        let got = '';
        const done = (v) => { s.destroy(); resolve(v); };
        s.on('data', (d) => { got += d.toString('latin1'); if (got.indexOf('\n') >= 0 || got.length > 255) done(got.startsWith('SSH-')); });
        s.on('timeout', () => done(false));
        s.on('error', () => done(false));
        s.on('end', () => done(false));
    });
}

function linkLocalIfaces() {
    const out = [];
    Object.entries(os.networkInterfaces()).forEach(([name, list]) => (list || []).forEach((a) => {
        if ((a.family === 'IPv4' || a.family === 4) && !a.internal && /^169\.254\./.test(a.address)) out.push({ name, address: a.address });
    }));
    return out;
}

/* the ENET gateway's address: the first answer to the identification broadcast sent from local; null after timeout */
function enetGateway(local, timeout) {
    return new Promise((resolve) => {
        const socks = [];
        let timer = null;
        let tick = null;
        const done = (v) => { clearTimeout(timer); clearInterval(tick); socks.forEach((s) => { try { s.close(); } catch (e) {} }); resolve(v); };
        const onMsg = (m, r) => { if (!m.equals(HSFZ_IDENT) && r.address !== local) done(r.address); };
        const open = (address, port, cb) => {
            const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            s.on('error', () => { try { s.close(); } catch (e) {} });
            s.on('message', onMsg);
            s.bind({ address, port }, () => { socks.push(s); cb && cb(s); });
        };
        open('0.0.0.0', 6811); // a gateway may answer by broadcast to the identification port
        open(local, 0, (s) => {
            s.setBroadcast(true);
            const send = () => ['169.254.255.255', '255.255.255.255'].forEach((dst) => s.send(HSFZ_IDENT, 6811, dst, () => {}));
            send();
            tick = setInterval(send, 1000);
        });
        timer = setTimeout(() => done(null), timeout || 6000);
    });
}

/* "a.b.c.d" from a positive answer 62 17 2A xx a b c d (payload after the two address bytes), else null */
function addressFromDid(p) {
    return p.length >= 8 && p[0] === 0x62 && p[1] === 0x17 && p[2] === 0x2a ? Array.from(p.slice(4, 8)).join('.') : null;
}

function hsfzRequest(uds) {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(2 + uds.length, 0);
    h.writeUInt16BE(0x0001, 4);
    h[6] = 0xf4; // tester
    h[7] = 0x63; // head unit
    return Buffer.concat([h, uds]);
}

/* the head unit's own address, read through the gateway (DID 22 17 2A, nothing else sent); null when it does not say */
function headUnitAddress(gw, local, timeout) {
    return new Promise((resolve) => {
        const s = net.connect({ host: gw, port: 6801, localAddress: local });
        let buf = Buffer.alloc(0);
        const timer = setTimeout(() => done(null), timeout || 8000);
        function done(v) { clearTimeout(timer); s.destroy(); resolve(v); }
        s.on('connect', () => s.write(hsfzRequest(Buffer.from([0x22, 0x17, 0x2a]))));
        s.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 6 && buf.length >= 6 + buf.readUInt32BE(0)) {
                const len = buf.readUInt32BE(0);
                const control = buf.readUInt16BE(4);
                const p = buf.slice(8, 6 + len);
                buf = buf.slice(6 + len);
                // acks (0x0002), empty frames and "response pending" (7F xx 78) are not the answer
                if (control !== 0x0001 || !p.length || (p.length >= 3 && p[0] === 0x7f && p[2] === 0x78)) continue;
                done(addressFromDid(p));
                return;
            }
        });
        s.on('error', () => done(null));
        s.on('end', () => done(null));
    });
}

const readIp = (file) => { try { const ip = fs.readFileSync(file, 'utf8').trim(); return /^169\.254\.\d+\.\d+$/.test(ip) ? ip : null; } catch (e) { return null; } };

async function findHeadUnit(o) {
    process.stdout.write('Suche die Headunit ...\n');
    if (await sshAnswers(HOTSPOT_HU, null, 3000)) { o.host = HOTSPOT_HU; process.stdout.write('gefunden über den Hotspot des Autos: ' + HOTSPOT_HU + '\n'); return; }
    const ifaces = linkLocalIfaces();
    if (!ifaces.length) die('FEHLER: kein ENET-Kabel erkannt (keine 169.254.x.x-Adresse am PC). Kabel prüfen, Zündung an - oder --host <MGU-IP> angeben.');
    const tried = [];
    for (const i of ifaces) {
        const gw = await enetGateway(i.address);
        const reported = gw ? await headUnitAddress(gw, i.address) : null;
        const candidates = [reported, readIp(LAST_FILE), readIp(MGU_STORE_LAST)]
            .filter((c, k, a) => c && /^169\.254\./.test(c) && c !== i.address && a.indexOf(c) === k);
        for (const c of candidates) {
            tried.push(c);
            if (await sshAnswers(c, i.address)) {
                o.host = c;
                o.bind = i.address;
                try { fs.mkdirSync(path.dirname(LAST_FILE), { recursive: true }); fs.writeFileSync(LAST_FILE, c + '\n'); } catch (e) {}
                process.stdout.write('gefunden über ENET (' + i.name + '): Headunit ' + c + (gw ? ', Gateway ' + gw : '') + '\n');
                return;
            }
        }
        if (!gw) process.stdout.write('auf ' + i.name + ' (' + i.address + ') antwortet kein BMW-Gateway\n');
        else if (!reported) process.stdout.write('Gateway ' + gw + ' nennt keine Headunit-Adresse\n');
    }
    die('FEHLER: Headunit nicht gefunden' + (tried.length ? ' (SSH antwortet nicht auf ' + tried.join(', ') + ' - SSH freigeschaltet? nach Neustart evtl. ssh_enable erneut)' : '') +
        '. Sonst --host <MGU-IP> angeben.');
}

/* ---- install from the laptop ----------------------------------------------------------- */

const DEPLOY = '/var/opt/mgu-deploy/mgu-deploy.sh';

/* yes/no on the console: j, ja, y, yes = yes; anything else (Enter too) = no */
function askYes(question) {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(/^\s*(j|ja|y|yes)\s*$/i.test(a)); }));
}

/* diag (read only): which source the Store counts as each shared component's origin, the sources' ids, and the Store's rows
 * for them with their "blocked" reason (mgu-updater: state_dir/origins.json, sources.json, {"op":"status"} from any app). */
const ON_CAR_DIAG = [
    "var fs = require('fs'), net = require('net');",
    "var IDS = ['cluster-render', 'waze-on-cluster', 'cockpit-fullview', 'livecockpit', 'robertn_waze_cluster'];",
    "function rd(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }",
    "var o = rd('/var/opt/mgu-updater/state/origins.json') || {};",
    "console.log('== origins.json'); IDS.forEach(function (id) { console.log(id + '  ' + JSON.stringify(o[id] || null)); });",
    "var s = rd('/var/opt/mgu-updater/sources.json'); s = (s && s.sources) || (Array.isArray(s) ? s : []);",
    "console.log('== sources'); s.forEach(function (d) { console.log(d.id + '  ' + d.type + '  ' + (d.repo || d.url || '')); });",
    "var c = net.connect('/dev/shm/mgu-updater/updater.sock'), buf = '';",
    "c.on('error', function (e) { console.log('Updater nicht erreichbar: ' + e.message); process.exit(0); });",
    "c.on('connect', function () { c.write(JSON.stringify({ op: 'status', rid: 'diag' }) + '\\n'); });",
    "c.on('data', function (d) { buf += d; var i; while ((i = buf.indexOf('\\n')) >= 0) { var line = buf.slice(0, i); buf = buf.slice(i + 1); var m; try { m = JSON.parse(line); } catch (e) { continue; }",
    "  if (m.type !== 'state' || !m.components) continue; console.log('== Store-Zeilen');",
    "  m.components.forEach(function (r) { var base = r.listedId || r.installAs || String(r.id).split('@')[0]; if (IDS.indexOf(base) < 0) return;",
    "    console.log(r.id + ' | source ' + r.source + ' | installed ' + r.installed + ' | version ' + r.version + ' | status ' + r.status + ' | blocked ' + r.blocked); });",
    "  process.exit(0); } });",
    "setTimeout(function () { console.log('kein Status vom Updater (8 s)'); process.exit(0); }, 8000);",
].join('\n');

const CACHE = process.env.LIVECOCKPIT_CACHE || path.join(os.homedir(), 'livecockpit-pakete');
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9@._+-]*\.tgz$/;

function fetchBuf(url, hops) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'livecockpit-install' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (hops || 0) < 5) {
                res.resume();
                resolve(fetchBuf(new URL(res.headers.location, url).toString(), (hops || 0) + 1));
                return;
            }
            if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + ' für ' + url)); return; }
            const parts = [];
            res.on('data', (d) => parts.push(d));
            res.on('end', () => resolve(Buffer.concat(parts)));
            res.on('error', reject);
        }).on('error', reject);
    });
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/* Installed by default: LiveCockpit and our "Maps on cluster" app (the map's settings on the iDrive; otherwise the
 * Store shows our row of it as "Not installable" next to another source's copy). */
const DEFAULT_IDS = ['livecockpit', 'robertn_waze_cluster'];

/* DEFAULT_IDS and what they require (as far as the catalog has it), requirements first; --all: every component. */
function pick(components, all) {
    const byId = new Map(components.map((c) => [c.id, c]));
    const order = [];
    const seen = new Set();
    const visit = (id) => {
        const c = byId.get(id);
        if (!c || seen.has(id)) return;
        seen.add(id);
        Object.keys(c.requires || {}).forEach(visit);
        order.push(c);
    };
    if (all) components.forEach((c) => visit(c.id)); else DEFAULT_IDS.forEach(visit);
    return order;
}

/* The signed vehicle allowlist (the app's own source, gate_key.js URLS). The app takes a new car only after one
 * online check; a car without internet stays "Freigabeliste offline". So the laptop brings the list along and puts it
 * where the app caches its last good list (<oap>/oap_<uid>/data/vehicle-gate.json); the app verifies its signature
 * and seq itself at the next start, so this cannot approve anything the signed list does not. */
const ALLOWLIST_URLS = [
    'https://github.com/skillZeeZ/livecockpit/releases/download/allowlist/allowlist.signed.json',
    'https://raw.githubusercontent.com/skillZeeZ/livecockpit/main/allowlist/allowlist.signed.json',
];
function allowlistInfo(signed) {
    try {
        if (!signed || typeof signed.payload !== 'string' || typeof signed.sig !== 'string') return null;
        const p = JSON.parse(Buffer.from(signed.payload, 'base64').toString('utf8'));
        if (!p || p.app !== 'livecockpit' || !Number.isInteger(p.seq) || !Array.isArray(p.vehicles)) return null;
        return { seq: p.seq, codes: p.vehicles.map((v) => String(v.code || '').toUpperCase().replace(/[^0-9A-F]/g, '')) };
    } catch (e) { return null; }
}
async function loadAllowlist(dir, offline) {
    const file = path.join(dir, '..', 'allowlist.signed.json');
    if (!offline) {
        for (const u of ALLOWLIST_URLS) {
            try {
                const buf = await fetchBuf(u);
                const signed = JSON.parse(buf.toString('utf8'));
                if (allowlistInfo(signed)) { fs.writeFileSync(file, buf); return signed; }
            } catch (e) { /* next */ }
        }
    }
    try { const signed = JSON.parse(fs.readFileSync(file, 'utf8')); return allowlistInfo(signed) ? signed : null; } catch (e) { return null; }
}
/* On the car (its Node 8): finds LiveCockpit's data folder and writes the list there unless the car already has
 * the same or a newer one. Keeps the cached code; the file gets the folder's owner (the app writes it later). */
function seedAllowlistScript(signed, code) {
    return [
        "var fs = require('fs'), R = '/var/opt/public/oap', L = " + JSON.stringify({ payload: signed.payload, sig: signed.sig }) + ", C = " + JSON.stringify(code || null) + ", t0 = Date.now();",
        // the newest home of LiveCockpit (an old home can survive a re-install under a new uid); on a first install
        // MainApp makes it only a little after the deploy tool is done, so wait for it (up to 2 minutes)
        "function find() { var best = null, bt = -1; try { fs.readdirSync(R).forEach(function (d) { if (!/^oap_[0-9]+$/.test(d)) return; try { var p = JSON.parse(fs.readFileSync(R + '/' + d + '/source/package.json', 'utf8')); if (!p || p.name !== 'livecockpit') return; var dd = R + '/' + d + '/data', t = fs.statSync(R + '/' + d + '/source/package.json').mtime.getTime(); if (fs.existsSync(dd) && t > bt) { best = dd; bt = t; } } catch (e) {} }); } catch (e) {} return best; }",
        "function seq(l) { try { return JSON.parse(Buffer.from(l.payload, 'base64').toString('utf8')).seq; } catch (e) { return -1; } }",
        "function go() { var D = find(); if (!D) { if (Date.now() - t0 < 120000) return setTimeout(go, 3000); console.log('Hinweis: LiveCockpit-Datenordner nicht gefunden - die Freigabe kommt mit dem ersten Internet am Auto.'); process.exit(0); }",
        "  var F = D + '/vehicle-gate.json', old = {}; try { old = JSON.parse(fs.readFileSync(F, 'utf8')) || {}; } catch (e) {}",
        "  var code = C || old.code || null, newer = !(old.list && seq(old.list) >= seq(L));",
        "  if (!newer && old.code === code) { console.log('OK: Freigabeliste auf dem Auto ist aktuell (Stand ' + seq(old.list) + ')' + (code ? ', Freigabecode ' + code : '')); process.exit(0); }",
        "  var st = fs.statSync(D), tmp = F + '.lc';",
        "  fs.writeFileSync(tmp, JSON.stringify({ code: code, list: newer ? L : old.list, savedAt: new Date().toISOString() }));",
        "  try { fs.chownSync(tmp, st.uid, st.gid); } catch (e) {}",
        "  fs.renameSync(tmp, F); console.log('OK: Freigabeliste (Stand ' + seq(newer ? L : old.list) + ')' + (code ? ' + Freigabecode ' + code : '') + ' aufs Auto gelegt - gilt ab dem nächsten Start von LiveCockpit, auch ohne Internet und ohne Zündung.'); }",
        "go();",
    ].join('\n');
}

/* The VIN from --vin or from the key's path (the website's line: ...\\enrollments\\<VIN>\\id_rsa) -> the approval code
 * (sha256, no secret), so the car is approved at the first start even before LiveCockpit could read the VIN itself. */
function codeFromArgs(args, o) {
    const i = args.indexOf('--vin');
    const vin = String(i >= 0 ? args[i + 1] || '' : ((/enrollments[\\/]([A-HJ-NPR-Z0-9]{17})[\\/]/i.exec(o.identity || '') || [])[1] || '')).toUpperCase();
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return null;
    return crypto.createHash('sha256').update('livecockpit-vin-v1:' + vin, 'utf8').digest('hex').slice(0, 12).toUpperCase();
}

async function installMain(args, o, target) {
    const all = args.indexOf('--all') >= 0;
    const offline = args.indexOf('--offline') >= 0;
    const checkOnly = args.indexOf('--check') >= 0;
    let reboot = args.indexOf('--neustart') >= 0 || args.indexOf('--reboot') >= 0;
    const cat = catalogFor(target);
    const url = cat.url;
    const code = cat.code || codeFromArgs(args, o);
    const key = url.split('/').pop().replace(/\.json$/, '');
    const dir = path.join(CACHE, key);
    fs.mkdirSync(dir, { recursive: true });
    process.stdout.write((code ? 'Fahrzeug ' + fmtCode(code) + '\n' : '') + 'Quelle  ' + url + '\nPakete  ' + dir + '\n\n');

    // 1) the car's catalog: fresh from the web, else the copy from the last run (offline at the car)
    const catFile = path.join(dir, 'catalog.json');
    let catalog = null;
    if (!offline) {
        // GitHub Pages answers 503 now and then: a few tries, also the same file under <key>/catalog.json
        const tries = [url, url.replace(/\.json$/, '/catalog.json'), url, url.replace(/\.json$/, '/catalog.json')];
        let lastErr = null;
        for (let i = 0; i < tries.length && !catalog; i++) {
            try {
                const buf = await fetchBuf(tries[i] + (i ? '?r=' + Date.now() : ''));
                catalog = JSON.parse(buf.toString('utf8'));
                fs.writeFileSync(catFile, buf);
            } catch (e) {
                lastErr = e;
                if (i < tries.length - 1) await new Promise((r) => setTimeout(r, 3000));
            }
        }
        if (!catalog) process.stdout.write('Kein Internet für den Katalog (' + (lastErr && lastErr.message) + ') - nehme die gespeicherte Kopie.\n');
    }
    if (!catalog) {
        try { catalog = JSON.parse(fs.readFileSync(catFile, 'utf8')); } catch (e) {
            die('FEHLER: kein Katalog - einmal mit Internet ausführen (lädt alles vor), dann geht es auch offline am Auto.');
        }
    }
    const list = pick(Array.isArray(catalog.components) ? catalog.components : [], all);
    if (!list.some((c) => c.id === 'livecockpit')) die('FEHLER: LiveCockpit steht nicht im Katalog dieses Autos (freigegeben?)');

    // the vehicle allowlist, so a car without internet is approved too
    const allow = await loadAllowlist(dir, offline);
    const allowInfo = allowlistInfo(allow);
    if (!allow) process.stdout.write('Hinweis: Freigabeliste nicht geladen - das Auto braucht dann einmal Internet für die Freigabe.\n');
    else if (code && allowInfo.codes.indexOf(String(code).toUpperCase().replace(/[^0-9A-F]/g, '')) < 0) process.stdout.write('WARNUNG: ' + fmtCode(code) + ' steht (noch) nicht auf der Freigabeliste (Stand ' + allowInfo.seq + ') - LiveCockpit bleibt dort gesperrt.\n');

    // 2) the packages, each checked against the catalog's size and sha256
    const files = [];
    for (const c of list) {
        const a = c.artifact || {};
        if (!SAFE_NAME.test(a.name || '') || !/^[0-9a-f]{64}$/.test(a.sha256 || '')) die('FEHLER: Katalogeintrag ' + c.id + ' ohne gültiges Paket');
        const file = path.join(dir, a.name);
        let buf = null;
        try { buf = fs.readFileSync(file); } catch (e) {}
        if (!buf || sha256(buf) !== a.sha256) {
            if (offline) die('FEHLER: ' + a.name + ' fehlt im Paketordner - einmal mit Internet ausführen.');
            process.stdout.write('lade ' + a.name + ' (' + Math.round((a.size || 0) / 1048576) + ' MB) ...\n');
            buf = null;
            for (let t = 0; t < 4 && !buf; t++) {
                try { buf = await fetchBuf(a.url + (t ? '?r=' + Date.now() : '')); } catch (e) {
                    if (t === 3) throw e;
                    process.stdout.write('  ' + e.message + ' - neuer Versuch ...\n');
                    await new Promise((r) => setTimeout(r, 4000));
                }
            }
            if ((a.size && buf.length !== a.size) || sha256(buf) !== a.sha256) die('FEHLER: ' + a.name + ' passt nicht zum Katalog (Größe/sha256)');
            fs.writeFileSync(file, buf);
        }
        files.push({ c, name: a.name, buf });
    }
    process.stdout.write('Pakete bereit: ' + files.map((f) => f.c.id + '@' + f.c.version).join(', ') + '\n');
    if (args.indexOf('--download') >= 0) { process.stdout.write('Nur geladen (--download). Am Auto: dasselbe ohne --download, auch ohne Internet.\n'); return 0; }

    if (!o.host) await findHeadUnit(o);

    // 3) on the car: the deploy tool must be there (MGU Store first-install)
    const pre = ssh(o, '[ -f ' + DEPLOY + ' ] && [ -x /usr/bin/node ] && echo ok || echo none', '', true);
    if (pre.stdout.trim() !== 'ok') die('FEHLER: auf dem Auto ist kein MGU Store (' + DEPLOY + ' fehlt) - zuerst first-install, Headunit neu starten.');
    const K = '/var/opt/lc-install-' + crypto.randomBytes(5).toString('hex');
    if (ssh(o, 'mkdir -m 700 ' + K, '').status !== 0) die('FEHLER: konnte ' + K + ' nicht anlegen');
    let status = 1;
    try {
        for (const f of files) {
            process.stdout.write('übertrage ' + f.name + ' ...\n');
            // throw, not die: die exits before the finally below clears the folder on the car
            if (ssh(o, 'cat > ' + K + "/'" + f.name + "'", f.buf).status !== 0) throw new Error('Übertragung von ' + f.name + ' abgebrochen');
        }
        // 4) install, requirements first; each its own transaction. 2 = refused before changing anything: left out, the rest goes on.
        const lines = ['K=' + K, 'fail=0', 'left=0'];
        if (checkOnly) {
            lines.push('sh ' + DEPLOY + ' check' + files.map((f) => " --artifact $K/'" + f.name + "'").join('') + ' || fail=$?');
        } else {
            files.forEach((f) => {
                lines.push('if [ $fail -eq 0 ]; then',
                    "echo '== " + f.c.id + '@' + f.c.version + "'",
                    'sh ' + DEPLOY + " install --artifact $K/'" + f.name + "' --skip-older" + (f.c.kind === 'tool' ? ' --other-source' : '') + ' --yes',
                    'st=$?',
                    "if [ $st -eq 2 ]; then echo 'AUSGELASSEN: " + f.c.id + " (vom Deploy-Tool abgelehnt, nichts geändert)'; left=1; elif [ $st -ne 0 ]; then fail=$st; fi",
                    'fi');
            });
        }
        lines.push('[ $fail -ne 0 ] && exit $fail', '[ $left -ne 0 ] && exit 10', 'exit 0');
        const script = lines.join('\n') + '\n';
        status = ssh(o, 'sh -s', script).status;
    } finally {
        ssh(o, 'rm -rf ' + K, '');
    }
    if (status !== 0 && status !== 10) die('\nFEHLER: Installation abgebrochen (Exit ' + status + '). Was schon drauf ist, bleibt; das Deploy-Tool rollt nur das fehlgeschlagene Paket zurück.');
    if (checkOnly) { process.stdout.write('\nPrüfung ok - nichts installiert (--check).\n'); return 0; }

    // 5) the source, so the Store shows updates once the car is online
    process.stdout.write('\nQuelle im Store eintragen (für spätere Updates):\n');
    if (addSource(o, url) !== 0) process.stdout.write('Hinweis: Quelle nicht eingetragen - LiveCockpit läuft trotzdem; Quelle später nachtragen (ohne "install").\n');
    // 6) the vehicle allowlist (+ approval code) into LiveCockpit's cache, last before the restart: an app already
    //    running keeps its old list in memory and could write it back over an earlier copy
    if (allow) {
        process.stdout.write('\nFreigabeliste aufs Auto (wartet bis zu 2 Minuten auf LiveCockpit):\n');
        const r = ssh(o, 'node -', seedAllowlistScript(allow, code), true);
        process.stdout.write(r.stdout || (r.status !== 0 ? 'Hinweis: Freigabeliste nicht abgelegt (Exit ' + r.status + ').\n' : ''));
    }
    process.stdout.write(status === 10 ? '\nFERTIG, ABER: mindestens ein Paket wurde ausgelassen (siehe AUSGELASSEN oben) - LiveCockpit braucht es evtl.; im Store prüfen.\n' : '\nFERTIG: LiveCockpit ist installiert.\n');
    // without --neustart: ask, when someone sits at the console (not in a script)
    if (!reboot && process.stdin.isTTY) reboot = await askYes('\nHeadunit jetzt neu starten? (j/n) ');
    else if (!reboot) process.stdout.write('Neustart nicht verlangt - LiveCockpit startet beim nächsten Start der Headunit.\n');
    if (reboot) restartHeadUnit(o);
    return 0;
}

/* Restarts the head unit the way the car itself does (and the Store's "Restart head unit"): the Node State
 * Manager's normal restart (nsm_control), which goes down within a second instead of a full Linux shutdown.
 * First this start's boot id goes to mgu-deploy's restart-requested, so its safe mode does not count the
 * restart as a failed start. Falls back to a plain reboot when nsm_control is missing or refuses.
 * Remote command: no double quotes or backslashes (Windows quoting). */
const RESTART_CMD = 'B=; { read B _ < /proc/sys/kernel/random/boot_id; } 2>/dev/null || :; ' +
    'R=/var/opt/mgu-deploy/restart-requested; [ -d /var/opt/mgu-deploy ] && [ x$B != x ] && echo $B > $R.lc && mv -f $R.lc $R; sync; ' +
    'if [ -x /usr/bin/nsm_control ]; then /usr/bin/nsm_control --requestRestart 7 --normal 2>&1; else echo NO_NSM; fi';

function restartHeadUnit(o) {
    const r = ssh(o, RESTART_CMD, '', true);
    const out = r.stdout || '';
    const refused = /\[Error\.\s*([^\]]*)\]/.exec(out);
    if (r.status === 0 && !refused && !/NO_NSM/.test(out)) {
        process.stdout.write('Headunit startet jetzt neu (ca. 1 Minute) - danach ist LiveCockpit im Store.\n');
        return;
    }
    process.stdout.write('Schneller Neustart ' + (refused ? 'abgelehnt (' + refused[1].trim() + ')' : 'nicht verfügbar') + ' - normaler Neustart.\n');
    // detached on the car, so the SSH session ends cleanly before the head unit goes down
    ssh(o, "sync; nohup sh -c 'sleep 1; reboot' >/dev/null 2>&1 &", '');
    process.stdout.write('Headunit startet neu (ca. 1-2 Minuten) - danach ist LiveCockpit im Store.\n');
}

const USAGE = [
    'usage: node tools/gate/add-source.js <CODE | VIN | Katalog-URL> [--host <MGU IP>] [--identity <key>] [--print]   (ohne --host: Headunit wird gesucht)',
    '       node tools/gate/add-source.js install <CODE | VIN | Katalog-URL> [--host <MGU IP>] --identity <key> [--all] [--check] [--download] [--offline] [--neustart]',
    '       node tools/gate/add-source.js diag [--host <MGU IP>] --identity <key>   (nur lesen: Herkunft der Pakete im Store)',
].join('\n');

async function main() {
    const args = process.argv.slice(2);
    const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args.splice(i, 2)[1] : def; };
    const o = { host: opt('--host', null), bind: null, identity: opt('--identity', DEFAULT_KEY) };
    const words = args.filter((a) => !a.startsWith('--'));
    if (words[0] === 'install') {
        if (!words[1]) die(USAGE);
        process.exit(await installMain(args, o, words[1]));
    }
    if (words[0] === 'diag') {
        if (!o.host) await findHeadUnit(o);
        const r = ssh(o, 'node -', ON_CAR_DIAG, true);
        process.stdout.write(r.stdout);
        process.exit(r.status);
    }
    const target = words[0];
    if (!target) die(USAGE);
    const { code, url } = catalogFor(target);
    process.stdout.write((code ? 'Fahrzeug ' + fmtCode(code) + '\n' : '') + 'Quelle  ' + url + '\n');
    if (args.indexOf('--print') >= 0) {
        // one line for an SSH session on the car: the script as base64, decoded by the car's own Node (no base64 tool needed)
        process.stdout.write('\n1) Am PC per SSH auf die Headunit:\nssh -i "' + o.identity + '" root@' + (o.host || '<MGU-IP>') +
            '\n\n2) Wenn die Eingabe root@...# zeigt, DORT einfügen (nicht in PowerShell am PC):\n' + pasteLine(url) + '\n');
        return;
    }
    if (!o.host) await findHeadUnit(o);
    process.exit(addSource(o, url));
}

main().catch((e) => die('FEHLER: ' + (e && e.message || e)));

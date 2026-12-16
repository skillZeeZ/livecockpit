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
 *
 * install: installs LiveCockpit from the laptop, no internet needed on the car (as mgu-store's first-install --from does):
 *   node tools/gate/add-source.js install <CODE | VIN | catalog URL> --host <MGU IP> --identity <key> [--all] [--check] [--download] [--offline]
 * fetches the car's catalog and the packages of livecockpit and what it requires (--all: every component) into
 * ~/livecockpit-pakete/<key>/ (sha256 checked; --download: only that, --offline: only from there), copies them over
 * SSH to /var/opt/lc-install-<rand>/ and installs each with the Store's deploy tool
 * (mgu-deploy.sh install --skip-older, tools --other-source as the updater does), requirements first, then adds the source
 * so the Store offers updates once the car is online. --check: the deploy tool's check only.
 *
 * --print: only print the address and a command to paste into an SSH session on the car.
 * Adding a source that is already there is harmless (the updater answers with its state).
 */
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
// only for a code or VIN (inside the repo); with a catalog URL this file runs on its own, e.g. downloaded onto a laptop
const repoModule = (...rel) => require(path.join(ROOT, ...rel));
const fmtCode = (code) => repoModule('apps', 'livecockpit', 'vehicle_gate.js').formatCode(code);
const REPO = process.env.LIVECOCKPIT_REPO || 'skillZeeZ/livecockpit';
const PRIVATE_DIR = process.env.LIVECOCKPIT_PRIVATE || path.join(os.homedir(), 'livecockpit-private');
const DEFAULT_HOST = '169.254.68.60';
const DEFAULT_KEY = 'C:/Users/Abdu/Desktop/MGU-SSH/data/assets/05_SSH_ROOT_KEY.pem';

/* Runs on the head unit (its Node), last argument = the catalog address. Old-Node safe.
 * A copy (base64) is in the booking admin (vectratech-mobility.github.de terminbuchung/admin.js, LC_ADD_B64): keep both in step. */
const ON_CAR = [
    "var fs = require('fs'), net = require('net'), url = process.argv[process.argv.length - 1], OAP = '/var/opt/public/oap', SOCK = '/dev/shm/mgu-updater/updater.sock', secret = '';",
    "if (process.platform !== 'linux') { console.log('FEHLER: Das ist der PC, nicht das Auto. Zuerst per SSH auf die Headunit (ssh -i <Schluessel> root@<MGU-IP>), dann diese Zeile DORT einfuegen.'); process.exit(6); }",
    "if (!fs.existsSync(OAP)) { console.log('FEHLER: Das ist keine iDrive-Headunit (kein ' + OAP + '). Per SSH auf der richtigen IP (MGU IP aus dem SSH-Freischalten)?'); process.exit(6); }",
    "try { fs.readdirSync(OAP).forEach(function (d) { if (secret) return; try { secret = fs.readFileSync(OAP + '/' + d + '/data/updater-secret', 'utf8').trim(); } catch (e) {} }); } catch (e) {}",
    "if (!secret) { try { secret = fs.readFileSync('/run/mgu-updater/web-secret', 'utf8').trim(); } catch (e) {} }",
    "if (!secret) { console.log(fs.existsSync(SOCK) ? 'FEHLER: Der MGU-Store-Updater laeuft, hat dem Store aber noch keinen Schluessel gegeben (updater-secret fehlt). Headunit neu starten, dann nochmal.' : 'FEHLER: Der MGU-Store-Updater laeuft nicht. Ist der MGU Store installiert? Nach first-install die Headunit neu starten, dann nochmal.'); process.exit(2); }",
    "var s = net.createConnection(SOCK), buf = '';",
    "var t = setTimeout(function () { console.log('FEHLER: der MGU Store antwortet nicht'); process.exit(3); }, 30000);",
    "s.on('error', function (e) { console.log('FEHLER: ' + e.message); process.exit(4); });",
    "s.on('connect', function () { s.write(JSON.stringify({ op: 'source-add', type: 'https', url: url, secret: secret, rid: 'lc-add' }) + '\\n'); });",
    "s.on('data', function (d) { buf += d; var i; while ((i = buf.indexOf('\\n')) >= 0) { var line = buf.slice(0, i), m = null; buf = buf.slice(i + 1);",
    "  try { m = JSON.parse(line); } catch (e) { continue; } if (!m || m.rid !== 'lc-add') continue; clearTimeout(t);",
    "  if (m.type === 'error') { var why = String(m.error || 'abgelehnt'); console.log(/already|exists|schon/i.test(why) ? 'OK: die Quelle ist schon eingetragen' : 'FEHLER: ' + why); process.exit(/already|exists|schon/i.test(why) ? 0 : 5); }",
    "  var src = (m.sources || []).filter(function (x) { return x && (x.url === url || x.label === url); })[0];",
    "  console.log('OK: Quelle eingetragen' + (src ? ' (' + src.id + ')' : '') + ' - der Store liest sie jetzt ein'); process.exit(0); } });",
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

function sshArgs(o, remote) {
    return ['-i', o.identity, '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes',
        'root@' + o.host, remote];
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

/* ---- install from the laptop ----------------------------------------------------------- */

const DEPLOY = '/var/opt/mgu-deploy/mgu-deploy.sh';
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

/* livecockpit and what it requires (as far as the catalog has it), requirements first; --all: every component. */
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
    if (all) components.forEach((c) => visit(c.id)); else visit('livecockpit');
    return order;
}

async function installMain(args, o, target) {
    const all = args.indexOf('--all') >= 0;
    const offline = args.indexOf('--offline') >= 0;
    const checkOnly = args.indexOf('--check') >= 0;
    const { code, url } = catalogFor(target);
    const key = url.split('/').pop().replace(/\.json$/, '');
    const dir = path.join(CACHE, key);
    fs.mkdirSync(dir, { recursive: true });
    process.stdout.write((code ? 'Fahrzeug ' + fmtCode(code) + '\n' : '') + 'Quelle  ' + url + '\nPakete  ' + dir + '\n\n');

    // 1) the car's catalog: fresh from the web, else the copy from the last run (offline at the car)
    const catFile = path.join(dir, 'catalog.json');
    let catalog = null;
    if (!offline) {
        try {
            const buf = await fetchBuf(url);
            catalog = JSON.parse(buf.toString('utf8'));
            fs.writeFileSync(catFile, buf);
        } catch (e) {
            process.stdout.write('Kein Internet für den Katalog (' + e.message + ') - nehme die gespeicherte Kopie.\n');
        }
    }
    if (!catalog) {
        try { catalog = JSON.parse(fs.readFileSync(catFile, 'utf8')); } catch (e) {
            die('FEHLER: kein Katalog - einmal mit Internet ausführen (lädt alles vor), dann geht es auch offline am Auto.');
        }
    }
    const list = pick(Array.isArray(catalog.components) ? catalog.components : [], all);
    if (!list.some((c) => c.id === 'livecockpit')) die('FEHLER: LiveCockpit steht nicht im Katalog dieses Autos (freigegeben?)');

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
            buf = await fetchBuf(a.url);
            if ((a.size && buf.length !== a.size) || sha256(buf) !== a.sha256) die('FEHLER: ' + a.name + ' passt nicht zum Katalog (Größe/sha256)');
            fs.writeFileSync(file, buf);
        }
        files.push({ c, name: a.name, buf });
    }
    process.stdout.write('Pakete bereit: ' + files.map((f) => f.c.id + '@' + f.c.version).join(', ') + '\n');
    if (args.indexOf('--download') >= 0) { process.stdout.write('Nur geladen (--download). Am Auto: dasselbe ohne --download, auch ohne Internet.\n'); return 0; }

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
    process.stdout.write(status === 10 ? '\nFERTIG, ABER: mindestens ein Paket wurde ausgelassen (siehe AUSGELASSEN oben) - LiveCockpit braucht es evtl.; im Store prüfen.\n' : '\nFERTIG: LiveCockpit ist installiert.\n');
    return 0;
}

const USAGE = [
    'usage: node tools/gate/add-source.js <CODE | VIN | Katalog-URL> [--host <MGU IP>] [--identity <key>] [--print]',
    '       node tools/gate/add-source.js install <CODE | VIN | Katalog-URL> --host <MGU IP> --identity <key> [--all] [--check] [--download] [--offline]',
].join('\n');

async function main() {
    const args = process.argv.slice(2);
    const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args.splice(i, 2)[1] : def; };
    const o = { host: opt('--host', DEFAULT_HOST), identity: opt('--identity', DEFAULT_KEY) };
    const words = args.filter((a) => !a.startsWith('--'));
    if (words[0] === 'install') {
        if (!words[1]) die(USAGE);
        process.exit(await installMain(args, o, words[1]));
    }
    const target = words[0];
    if (!target) die(USAGE);
    const { code, url } = catalogFor(target);
    process.stdout.write((code ? 'Fahrzeug ' + fmtCode(code) + '\n' : '') + 'Quelle  ' + url + '\n');
    if (args.indexOf('--print') >= 0) {
        // one line for an SSH session on the car: the script as base64, decoded by the car's own Node (no base64 tool needed)
        process.stdout.write('\n1) Am PC per SSH auf die Headunit:\nssh -i "' + o.identity + '" root@' + o.host +
            '\n\n2) Wenn die Eingabe root@...# zeigt, DORT einfügen (nicht in PowerShell am PC):\n' + pasteLine(url) + '\n');
        return;
    }
    process.exit(addSource(o, url));
}

main().catch((e) => die('FEHLER: ' + (e && e.message || e)));

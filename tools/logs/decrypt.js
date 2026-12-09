#!/usr/bin/env node
'use strict';
// Open a LiveCockpit log bundle (Send logs).
//
//   node tools/logs/decrypt.js <bundle.lclog | upload-id> [out-dir]
//
// An upload id is fetched from the receiver first (LC_LOGS_URL = the worker's base URL,
// LC_LOGS_TOKEN = its ADMIN_TOKEN). The private key: LC_LOGS_KEY or ../livecockpit-private/log-upload-private.pem.
// Writes the parts (state JSON, lc-logs-*.tar.gz with woc-logs.tar.gz inside) into out-dir (default logs-<id>/).
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const { decrypt, parseContainer } = require(path.join(__dirname, '..', '..', 'apps', 'livecockpit', 'log_sender.js'));

function fetchBundle(id) {
    const base = process.env.LC_LOGS_URL;
    const token = process.env.LC_LOGS_TOKEN;
    if (!base || !token) throw new Error('set LC_LOGS_URL and LC_LOGS_TOKEN to fetch an upload id');
    return new Promise((resolve, reject) => {
        https.get(base.replace(/\/$/, '') + '/get/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + token } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error('HTTP ' + res.statusCode + ' ' + Buffer.concat(chunks)))));
        }).on('error', reject);
    });
}

async function main() {
    const arg = process.argv[2];
    if (!arg) { console.error('usage: decrypt.js <bundle.lclog | upload-id> [out-dir]'); process.exit(2); }
    const keyFile = process.env.LC_LOGS_KEY || path.join(__dirname, '..', '..', '..', 'livecockpit-private', 'log-upload-private.pem');
    const key = fs.readFileSync(keyFile, 'utf8');
    const isFile = fs.existsSync(arg);
    const enc = isFile ? fs.readFileSync(arg) : await fetchBundle(arg);
    const id = isFile ? path.basename(arg).replace(/\.[^.]+$/, '') : arg;
    const { header, parts } = parseContainer(zlib.gunzipSync(decrypt(enc, key)));
    const out = process.argv[3] || 'logs-' + id;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'header.json'), JSON.stringify(header, null, 1) + '\n');
    parts.forEach((p) => fs.writeFileSync(path.join(out, path.basename(p.name)), p.data));
    console.log(out + ': ' + parts.map((p) => p.name + ' (' + p.data.length + ' B)').join(', '));
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });

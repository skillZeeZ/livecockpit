// LiveCockpit log receiver (Cloudflare Worker + Workers KV), deployed from the owner's Cloudflare account.
//
//   POST /upload   body: the encrypted bundle (apps/livecockpit/log_sender.js), header X-LC-Code: approval code
//                  -> 200 {"id":"<id>"}; the bundle is kept in KV as logs/<id> for KEEP_DAYS
//   GET  /get/<id> header Authorization: Bearer <ADMIN_TOKEN secret> -> the stored bundle (owner only)
//   GET  /list     same auth -> the newest uploads
//
// Only cars on the public signed allowlist may upload (their approval code is in it); bundles are ciphertext,
// opened only with the private key kept off the repo (tools/logs/decrypt.js). No secret lives in the app.
const ALLOWLIST_URL = 'https://raw.githubusercontent.com/skillZeeZ/livecockpit/main/allowlist/allowlist.signed.json';
const MAX_BYTES = 16 * 1024 * 1024;
const PER_CODE_PER_DAY = 20;
const KEEP_DAYS = 90;

let cache = { at: 0, codes: null };

async function approvedCodes() {
    if (cache.codes && Date.now() - cache.at < 10 * 60 * 1000) return cache.codes;
    const r = await fetch(ALLOWLIST_URL, { cf: { cacheTtl: 300 } });
    if (!r.ok) throw new Error('allowlist ' + r.status);
    const signed = await r.json();
    const payload = JSON.parse(atob(signed.payload));
    const codes = new Set((payload.vehicles || []).map((v) => String(v.code || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase()));
    cache = { at: Date.now(), codes };
    return codes;
}

function json(obj, status) {
    return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}

function newId() {
    // 10 characters, no look-alikes: easy to read out from the car's screen
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const b = new Uint8Array(10);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => alphabet[x % alphabet.length]).join('');
}

function authed(req, env) {
    const h = req.headers.get('Authorization') || '';
    return Boolean(env.ADMIN_TOKEN) && h === 'Bearer ' + env.ADMIN_TOKEN;
}

export default {
    async fetch(req, env) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/upload') {
            const code = String(req.headers.get('X-LC-Code') || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
            if (code.length !== 12) return json({ error: 'no approval code' }, 403);
            let codes;
            try { codes = await approvedCodes(); } catch (e) { return json({ error: 'allowlist unavailable' }, 503); }
            if (!codes.has(code)) return json({ error: 'vehicle not approved' }, 403);
            const len = Number(req.headers.get('Content-Length') || 0);
            if (!len || len > MAX_BYTES) return json({ error: 'size' }, 413);
            const day = new Date().toISOString().slice(0, 10);
            const today = await env.LOGS.list({ prefix: 'count/' + day + '/' + code + '/', limit: PER_CODE_PER_DAY + 1 });
            if (today.keys.length >= PER_CODE_PER_DAY) return json({ error: 'too many uploads today' }, 429);
            const body = await req.arrayBuffer();
            if (body.byteLength > MAX_BYTES) return json({ error: 'size' }, 413);
            const head = new TextDecoder().decode(body.slice(0, 7));
            if (head !== 'LCENC1\n') return json({ error: 'not a LiveCockpit bundle' }, 400);
            const id = newId();
            await env.LOGS.put('logs/' + id, body, {
                expirationTtl: KEEP_DAYS * 86400,
                metadata: { code, version: String(req.headers.get('X-LC-Version') || '').slice(0, 20), at: new Date().toISOString(), size: body.byteLength },
            });
            await env.LOGS.put('count/' + day + '/' + code + '/' + id, '', { expirationTtl: 2 * 86400 });
            return json({ id });
        }
        if (req.method === 'GET' && url.pathname.startsWith('/get/')) {
            if (!authed(req, env)) return json({ error: 'forbidden' }, 403);
            const id = url.pathname.slice(5).replace(/[^0-9A-Z]/g, '');
            const obj = await env.LOGS.get('logs/' + id, 'arrayBuffer');
            if (!obj) return json({ error: 'not found' }, 404);
            return new Response(obj, { headers: { 'Content-Type': 'application/octet-stream' } });
        }
        if (req.method === 'GET' && url.pathname === '/list') {
            if (!authed(req, env)) return json({ error: 'forbidden' }, 403);
            const l = await env.LOGS.list({ prefix: 'logs/', limit: 1000 });
            const items = l.keys.map((k) => ({ id: k.name.slice(5), size: (k.metadata || {}).size, at: (k.metadata || {}).at, version: (k.metadata || {}).version }));
            items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
            return json({ items: items.slice(0, 100) });
        }
        return json({ error: 'not found' }, 404);
    },
};

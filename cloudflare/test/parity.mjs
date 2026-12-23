// Runs identical requests against the old Express server and the Worker and compares results.
// OLD, NEW, PASSWORD, HOOK_PORT and BACKUP come from the environment.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDatabase } from '../scripts/lib.mjs';

const { OLD, NEW, PASSWORD, HOOK_PORT, BACKUP } = process.env;
const source = readDatabase(join(BACKUP, 'watchlist.db'));
const hooks = { old: [], new: [] };
createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await req.toArray()));
    delete body.embeds[0].timestamp;
    hooks[req.url.slice(1)].push(JSON.stringify(body));
    res.writeHead(204).end();
}).listen(Number(HOOK_PORT)).unref();

let checks = 0;
const ok = name => console.log(`ok ${++checks} ${name}`);
const cookies = {};
async function call(base, method, path, body, auth = true) {
    const isForm = body instanceof FormData;
    const response = await fetch(base + path, {
        method, body: body && !isForm ? JSON.stringify(body) : body,
        headers: { ...(auth && cookies[base] && { Cookie: cookies[base] }), ...(body && !isForm && { 'Content-Type': 'application/json' }) }
    });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, headers: response.headers };
}
const VOLATILE = new Set(['created_at', 'approved_at', 'added_at', 'last_timer_reset', 'uploaded_at', 'filepath']);
function normalize(value, key) {
    if (Array.isArray(value)) return value.map(v => normalize(v));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort().map(([k, v]) => [k, normalize(v, k)]));
    if (VOLATILE.has(key) && value) return '<set>';
    return typeof value === 'number' ? Math.round(value * 1e9) / 1e9 : value;
}
async function same(name, method, path, makeBody, raw = false) {
    const [a, b] = await Promise.all([OLD, NEW].map(base => call(base, method, path, makeBody?.())));
    assert.equal(b.status, a.status, `${name}: status ${JSON.stringify(b.data)}`);
    assert.deepEqual(raw ? b.data : normalize(b.data), raw ? a.data : normalize(a.data), name);
    ok(name);
    return a.data;
}

// Locked down without a session; public on the old server.
for (const [m, p] of [['GET', '/api/submissions'], ['GET', '/api/submissions/53'], ['GET', '/api/watchlist'],
    ['GET', '/api/pending-reviews'], ['DELETE', '/api/submissions/53'], ['GET', '/api/test-discord'],
    ['GET', `/api/files/${source.attachments[0].filepath}`]]) {
    assert.equal((await call(NEW, m, p)).status, 401, p);
}
for (const p of ['/data/watchlist.db', '/server/watchlist.db', '/server/server.js']) assert.equal((await call(NEW, 'GET', p)).status, 404, p);
assert.equal((await call(NEW, 'POST', '/api/admin/import', {})).status, 404);
ok('private routes and files are not reachable anonymously');

for (const base of [OLD, NEW]) {
    assert.equal((await call(base, 'POST', '/api/login', { username: 'paxton', password: 'wrong' })).status, 401);
    const login = await call(base, 'POST', '/api/login', { username: 'paxton', password: PASSWORD });
    assert.equal(login.status, 200);
    cookies[base] = login.headers.get('set-cookie').split(';')[0];
}
ok('login with migrated bcrypt hash');

await same('/me', 'GET', '/api/me');
const list = await same('submissions, exact', 'GET', '/api/submissions', null, true);
assert.equal(list.length, source.submissions.length);
await same('watchlist, exact', 'GET', '/api/watchlist', null, true);
await same('pending reviews, exact', 'GET', '/api/pending-reviews', null, true);
for (const { id } of list) await same(`submission ${id}, exact`, 'GET', `/api/submissions/${id}`, null, true);
await same('missing submission', 'GET', '/api/submissions/99999');

for (const file of source.attachments) {
    const response = await fetch(`${NEW}/api/files/${file.filepath}`, { headers: { Cookie: cookies[NEW] } });
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(BACKUP, 'uploads', file.filepath))), file.filepath);
}
ok(`${source.attachments.length} attachments are byte-identical`);

const big = Buffer.alloc(3 * 1024 * 1024 + 17, 'olc');
const form = (extra, file) => () => {
    const f = new FormData();
    const base = { confidenceLevel: 8, technicalScore: 7, fundamentalsScore: 6, themeScore: 9, sectorScore: 5, finalScore: 7.25, reasoning: "It's <b>good</b>; DROP TABLE", entryRange: '10-12', sellRange: '', timeHorizon: '6 months' };
    for (const [k, v] of Object.entries({ ...base, ...extra })) f.append(k, String(v));
    if (file) f.append('attachments', new File([file.bytes], file.name, { type: 'application/pdf' }));
    return f;
};
const { submissionId: id } = await same('create submission with 3MB file', 'POST', '/api/submissions',
    form({ ticker: 'zzzq', companyName: 'Parity Co', submitterName: 'Paxton Thompson', sector: 'Tech' }, { bytes: big, name: 'Q3 report (1).pdf' }));
await same('own review rejected', 'POST', '/api/reviews', form({ submissionId: id, reviewerName: 'Paxton Thompson' }));
await same('review 1 with file', 'POST', '/api/reviews', form({ submissionId: id, reviewerName: 'Sam Thoresen', finalScore: 5.5 }, { bytes: big, name: 'r.pdf' }));
await same('duplicate review rejected', 'POST', '/api/reviews', form({ submissionId: id, reviewerName: 'Sam Thoresen' }));
await same('reviews hidden until 3', 'GET', `/api/submissions/${id}`);
await same('review 2', 'POST', '/api/reviews', form({ submissionId: id, reviewerName: 'Alex Evenson', finalScore: 6 }));
await same('review 3', 'POST', '/api/reviews', form({ submissionId: id, reviewerName: 'Garett Lake', finalScore: 9 }));
const detail = await same('reviews revealed', 'GET', `/api/submissions/${id}`);
assert.equal(detail.status, 'under_review');
const mine = (await call(NEW, 'GET', `/api/submissions/${id}`)).data.attachments[0];
const got = await fetch(`${NEW}/api/files/${mine.filepath}`, { headers: { Cookie: cookies[NEW] } });
assert.ok(Buffer.from(await got.arrayBuffer()).equals(big)); ok('uploaded file round-trips');

for (const [action, path] of [['approve', `/api/watchlist/approve/${id}`], ['mark portfolio', `/api/watchlist/mark-portfolio/${id}`],
    ['reset timer', `/api/watchlist/reset-timer/${id}`], ['remove', `/api/watchlist/remove/${id}`], ['deny', `/api/submissions/${id}/deny`]]) {
    await same(action, 'POST', path);
    await same(`watchlist after ${action}`, 'GET', '/api/watchlist');
}
await same('delete', 'DELETE', `/api/submissions/${id}`);
await same('submissions restored', 'GET', '/api/submissions', null, true);
assert.equal((await call(NEW, 'GET', `/api/files/${mine.filepath}`)).status, 404); ok('files removed with submission');

await new Promise(r => setTimeout(r, 500));
assert.equal(hooks.old.length, 5);
assert.deepEqual(hooks.new.sort(), hooks.old.sort()); ok('Discord messages are identical');
hooks.new.length = 0;
assert.equal((await call(NEW, 'GET', '/__scheduled?cron=0+21+*+*+SUN')).status, 200);
await new Promise(r => setTimeout(r, 300));
assert.equal(hooks.new.length, 1); console.log(JSON.parse(hooks.new[0]).embeds[0].description); ok('Sunday reminder fires');

const evil = await fetch(`${NEW}/api/me`, { headers: { Origin: 'https://evil.example', Cookie: cookies[NEW] } });
assert.equal(evil.status, 403);
const good = await fetch(`${NEW}/api/me`, { headers: { Origin: 'https://oldlogancapital.com', Cookie: cookies[NEW] } });
assert.equal(good.headers.get('access-control-allow-origin'), 'https://oldlogancapital.com');
assert.equal(good.headers.get('access-control-allow-credentials'), 'true'); ok('CORS');
const stock = await call(NEW, 'GET', '/api/stock/INTC');
assert.ok(stock.data.price > 0, JSON.stringify(stock.data)); ok(`stock price ${JSON.stringify(stock.data)}`);

await call(NEW, 'POST', '/api/logout');
assert.equal((await call(NEW, 'GET', '/api/me')).status, 401); ok('logout revokes the session');
let last; for (let i = 0; i < 5; i++) last = await call(NEW, 'POST', '/api/login', { username: 'paxton', password: 'x' });
assert.equal(last.status, 429); ok('login rate limit');
console.log(`\nALL ${checks} CHECKS PASSED`);

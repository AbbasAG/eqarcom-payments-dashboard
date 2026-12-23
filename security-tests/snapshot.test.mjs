// Tests for the saved copy of the live units (functions/snapshot.js), run in
// the same emulators as rules.test.mjs. All data here is made up.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';
import { ref, getBytes, getMetadata } from 'firebase/storage';

const require = createRequire(new URL('../functions/index.js', import.meta.url));
const { handle, loadInventory, _cache } = require('./inventory');
const { saveSnapshot, refreshAll, storageStore, jsonStore, tooFewToReplace, _saved } = require('./snapshot');

process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'demo-eqdashboards' });

const env = await initializeTestEnvironment({
  projectId: 'demo-eqdashboards',
  firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 8080 },
  storage: { rules: readFileSync(new URL('../storage.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 9199 }
});
const IFZA = { id: 'ifza-tower', name: 'IFZA Tower', apiOrg: 'eqarat' };
const JVC = { id: 'jvc-10c', name: 'JVC 10C', apiOrg: 'eqarat' };
const owner = (email, prop) => ({ email, enabled: true, external: true, unitInventory: true, inventoryProperties: [prop] });
await env.withSecurityRulesDisabled(async (ctx) => {
  await setDoc(doc(ctx.firestore(), 'users', 'owner@ifza.test'), owner('owner@ifza.test', 'ifza-tower'));
  await setDoc(doc(ctx.firestore(), 'users', 'owner@jvc.test'), owner('owner@jvc.test', 'jvc-10c'));
});
const client = (email, email_verified) => env.authenticatedContext(email.replace(/\W/g, '_'), { email, email_verified }).storage();
const bucketName = ref(client('owner@ifza.test', true), 'x').bucket;
const real = storageStore(admin.storage().bucket(bucketName));

const rows = (n, name) => Array.from({ length: n }, (_, i) => ({ 'Property Name': name, 'Unit Number': `X-01-${100 + i}`, Status: 'Vacant', 'Built-up Area': '900' }));
const api = (list) => async () => ({ ok: true, json: async () => ({ success: true, result: list }) });
const down = async () => { throw new Error('API down'); };
const memory = (init = {}) => { const files = { ...init }; return { files, writes: 0, async read(id) { return files[id] || null; }, async write(id, d) { this.writes++; files[id] = d; } }; };
const reset = () => { _cache.clear(); _saved.clear(); };
const deps = (fetchImpl, store) => ({
  verifyToken: async (t) => ({ email: t, email_verified: true }),
  getUser: async (e) => ({ 'owner@ifza.test': owner(e, 'ifza-tower'), 'owner@jvc.test': owner(e, 'jvc-10c') })[e] || null,
  getProperty: async (id) => ({ 'ifza-tower': IFZA, 'jvc-10c': JVC })[id] || null,
  accessIds: () => ({ eqarat: 'test-key' }), fetchImpl,
  saveSnapshot: (p, inv) => saveSnapshot(p, inv, store)
});
const inv = (n, at = '2026-12-23T01:00:00.000Z') => ({ generatedAt: at, live: true, units: rows(n, 'x') });
const status = (p) => p.then(() => 200, (e) => e.status);

let passed = 0, failed = 0;
async function t(label, fn) {
  reset();
  try { await fn(); passed++; console.log('PASS  ' + label); }
  catch (e) { failed++; console.log('FAIL  ' + label + '\n      ' + (e.stack || e)); }
}
const both = [...rows(10, 'IFZA Tower'), ...rows(7, 'JVC 10C')];

await t('live load saves only the requested property', async () => {
  const s = memory();
  const out = await handle('Bearer owner@ifza.test', 'ifza-tower', deps(api(both), s));
  assert.equal(out.live, true);
  assert.deepEqual(Object.keys(s.files), ['ifza-tower']);
  assert.equal(s.files['ifza-tower'].units.length, 10);
  assert.equal(s.files['ifza-tower'].live, false);
  assert.equal(JSON.stringify(s.files).includes('test-key'), false);
});
await t('second property on the cached response still gets its own copy', async () => {
  const s = memory(), d = deps(api(both), s);
  await handle('Bearer owner@ifza.test', 'ifza-tower', d);
  await handle('Bearer owner@jvc.test', 'jvc-10c', d);
  assert.equal(s.files['jvc-10c'].units.length, 7);
});
await t('cached requests do not write again', async () => {
  const s = memory(), d = deps(api(both), s);
  for (let i = 0; i < 3; i++) await handle('Bearer owner@ifza.test', 'ifza-tower', d);
  assert.equal(s.writes, 1);
});
await t('refused request (other property) writes nothing', async () => {
  const s = memory();
  assert.equal(await status(handle('Bearer owner@ifza.test', 'jvc-10c', deps(api(both), s))), 403);
  assert.equal(s.writes, 0);
});
await t('API down, failed, or empty: good copy untouched', async () => {
  const good = inv(10, '2026-12-01T00:00:00.000Z');
  for (const f of [down, async () => ({ ok: false, status: 503 }), async () => ({ ok: true, json: async () => ({ success: false }) }), api([])]) {
    reset();
    const s = memory({ 'ifza-tower': good });
    assert.notEqual(await status(handle('Bearer owner@ifza.test', 'ifza-tower', deps(f, s))), 200);
    assert.equal(s.writes, 0);
  }
});
await t('sharp drop in units keeps the good copy; user still gets live', async () => {
  const s = memory({ 'ifza-tower': inv(230, '2026-12-01T00:00:00.000Z') });
  const out = await handle('Bearer owner@ifza.test', 'ifza-tower', deps(api(both), s));
  assert.equal(out.units.length, 10); assert.equal(s.files['ifza-tower'].units.length, 230);
});
await t('small drop is saved', async () => {
  const s = memory({ 'ifza-tower': inv(12, '2026-12-01T00:00:00.000Z') });
  assert.equal(await saveSnapshot(IFZA, inv(10), s), 'saved');
});
await t('corrected sourceName replaces the wrong building, even if smaller', async () => {
  const s = memory({ 'ifza-tower': { ...inv(500, '2026-12-01T00:00:00.000Z'), sourceName: 'Wrong Building' } });
  assert.equal(await saveSnapshot(IFZA, inv(10), s), 'saved');
  assert.equal(s.files['ifza-tower'].units.length, 10);
});
await t('older data never replaces a newer copy', async () => {
  const s = memory({ 'ifza-tower': inv(10, '2026-12-24T00:00:00.000Z') });
  assert.equal(await saveSnapshot(IFZA, inv(10), s), 'older');
});
await t('storage failure or hang does not cost the user live data', async () => {
  const bad = { read: async () => { throw new Error('storage down'); } }, hung = { read: () => new Promise(() => {}) };
  for (const s of [bad, hung]) { reset(); assert.equal((await handle('Bearer owner@ifza.test', 'ifza-tower', deps(api(both), s))).units.length, 10); }
});
await t('daily refresh: one bad property does not stop the others', async () => {
  const s = memory(), d = deps(api(both), s);
  const r = await refreshAll([{ id: 'gone', name: 'Not In Eqarcom' }, IFZA, JVC], (p) => loadInventory(p, d), s);
  assert.match(r.gone, /^failed/); assert.equal(r['ifza-tower'], 'saved'); assert.equal(r['jvc-10c'], 'saved');
});
await t('real storage: saved copy follows the access rules', async () => {
  const d = deps(api(both), real);
  await admin.storage().bucket(bucketName).file('private/inventory/ifza-tower/units.json').delete({ ignoreNotFound: true });
  await handle('Bearer owner@ifza.test', 'ifza-tower', d);
  const at = (c) => ref(c, 'private/inventory/ifza-tower/units.json');
  const mine = client('owner@ifza.test', true);
  const json = JSON.parse(new TextDecoder().decode(await getBytes(at(mine))));
  assert.equal(json.units.length, 10); assert.equal(json.live, false);
  assert.match((await getMetadata(at(mine))).contentType, /^application\/json/);
  await assert.rejects(getBytes(at(client('owner@jvc.test', true))), /unauthorized/);
  await assert.rejects(getBytes(at(client('owner@ifza.test', false))), /unauthorized/);
  await assert.rejects(getBytes(at(env.unauthenticatedContext().storage())), /unauthorized/);
});
await t('real storage: missing or unreadable copy is replaced', async () => {
  const f = admin.storage().bucket(bucketName).file('private/inventory/ifza-tower/units.json');
  await f.delete({ ignoreNotFound: true });
  assert.equal(await real.read('ifza-tower'), null);
  await f.save('not json');
  assert.equal(await saveSnapshot(IFZA, inv(10), real), 'saved');
  assert.equal((await real.read('ifza-tower')).units.length, 10);
});

// ── Ticket snapshot store (gzipped JSON at a fixed path) ─────────
const bucket = admin.storage().bucket(bucketName);
const tickets = jsonStore(bucket, 'private/tickets.json', { gzip: true });
const ticket = (no) => ({ 'Ticket No': no, 'Slot Date': '23-12-2026', 'Tenant Name': 'A Tenant' });

await t('tickets: missing file reads as null, not an error', async () => {
  await bucket.file('private/tickets.json').delete({ ignoreNotFound: true });
  assert.equal(await tickets.read(), null);
});

await t('tickets: a gzipped write reads back as the same array', async () => {
  const data = Array.from({ length: 500 }, (_, i) => ticket('SR-' + i));
  const { bytes, raw } = await tickets.write(data);
  assert.ok(bytes < raw, `gzip should shrink it (${bytes} vs ${raw})`);
  const back = await tickets.read();
  assert.equal(back.length, 500);
  assert.deepEqual(back[0], data[0]);
});

await t('tickets: the stored object is marked gzip so browsers decode it', async () => {
  await tickets.write([ticket('SR-1')]);
  const [meta] = await bucket.file('private/tickets.json').getMetadata();
  assert.equal(meta.contentEncoding, 'gzip');
  assert.equal(meta.contentType, 'application/json');
  assert.equal(meta.cacheControl, 'private, no-store');
});

await t('tickets: an uncompressed manual upload still reads', async () => {
  // admin.html uploads plain JSON; the store must not assume gzip.
  await bucket.file('private/tickets.json').save(JSON.stringify([ticket('SR-MANUAL')]), {
    resumable: false, contentType: 'application/json'
  });
  const back = await tickets.read();
  assert.equal(back[0]['Ticket No'], 'SR-MANUAL');
});

await t('tickets: an unreadable file reads as null rather than throwing', async () => {
  await bucket.file('private/tickets.json').save('not json at all');
  assert.equal(await tickets.read(), null);
});

await t('tickets: a tenant phone number never reaches storage', async () => {
  await tickets.write([ticket('SR-1')]);
  const text = JSON.stringify(await tickets.read());
  assert.ok(!text.includes('Tenant Mobile'));
});

await t('the replace guard refuses an empty or shrunken pull', async () => {
  assert.equal(tooFewToReplace(0, 1000), 'empty');
  assert.equal(tooFewToReplace(100, 1000), 'too-few');   // below half
  assert.equal(tooFewToReplace(600, 1000), null);        // a normal week
  assert.equal(tooFewToReplace(5, 0), null);             // nothing saved yet
});

await t('tickets: the file is readable under the live rules by a bookings user', async () => {
  await tickets.write([ticket('SR-1')]);
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'users', 'staff@eq.test'),
      { email: 'staff@eq.test', enabled: true, isAdmin: false, serviceBookings: true });
  });
  const at = (st) => ref(st, 'private/tickets.json');
  await assert.doesNotReject(getBytes(at(client('staff@eq.test', false))));
  await assert.rejects(getBytes(at(client('owner@ifza.test', true))), /unauthorized/);
});

console.log(`\n${passed} passed, ${failed} failed`);
await env.cleanup();
process.exit(failed ? 1 : 0);

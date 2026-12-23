// Firebase Cloud Functions for eqdashboards.com.
//
// inventoryUnits — live unit list for the owner-facing /inventory page.
//   GET https://europe-west1-eqarcom-dashboard.cloudfunctions.net/inventoryUnits?property=<id>
//   Authorization: Bearer <Firebase ID token>
// inventorySnapshots — once a day, refreshes the saved copy of every property
//   (see snapshot.js), so the page's fallback is at most about a day old.
// ticketsSnapshot — once a day, rebuilds private/tickets.json for the Service
//   Bookings page (see tickets.js). Unlike units, tickets are far too slow to
//   pull on a page load, so the page always reads the snapshot.
// ticketsRefresh — admin-only, on demand: the same full rebuild behind the
//   page's Refresh button.
// The EQARCOM access ids never reach the browser: they live in the
// EQARCOM_ACCESS_IDS secret as JSON, e.g. {"eqarat":"<access id>"}, keyed by
// the property's `apiOrg` field (default "eqarat"). A bare access id (no JSON)
// is accepted as the "eqarat" one.
//
// Deploy:  firebase functions:secrets:set EQARCOM_ACCESS_IDS
//          firebase deploy --only functions

const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { handle, loadInventory } = require('./inventory');
const { saveSnapshot, refreshAll, storageStore, jsonStore, tooFewToReplace } = require('./snapshot');
const { buildSnapshot, resolveMode, BudgetError } = require('./tickets');

// The secret is either JSON keyed by org ({"eqarat":"…","shamal":"…"}) or a
// single bare access id, which is taken as the "eqarat" one.
function parseAccessIds(value) {
  const v = String(value || '').trim();
  if (!v) return {};
  if (v.startsWith('{')) return JSON.parse(v);
  return { eqarat: v };
}

admin.initializeApp();
const db = admin.firestore();
const ACCESS_IDS = defineSecret('EQARCOM_ACCESS_IDS');

// Saved copies live next to the manual backup uploads (same path, same rules).
const store = storageStore(admin.storage().bucket('eqarcom-dashboard.firebasestorage.app'));
const accessIds = () => parseAccessIds(ACCESS_IDS.value());

exports.inventoryUnits = onRequest({
  region: 'europe-west1',
  secrets: [ACCESS_IDS],
  cors: ['https://eqdashboards.com', 'https://www.eqdashboards.com', 'http://localhost:8765', 'http://127.0.0.1:8765'],
  maxInstances: 5,
  timeoutSeconds: 60,
  memory: '256MiB'
}, async (req, res) => {
  if (req.method !== 'GET') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    const out = await handle(req.get('Authorization'), req.query.property, {
      // checkRevoked: a password reset or disabling the login ends old sessions here too.
      verifyToken: (t) => admin.auth().verifyIdToken(t, true),
      getUser: async (email) => { const s = await db.doc('users/' + email).get(); return s.exists ? s.data() : null; },
      getProperty: async (id) => { const s = await db.doc('inventory_properties/' + id).get(); return s.exists ? s.data() : null; },
      accessIds,
      fetchImpl: fetch,
      saveSnapshot: (prop, inventory) => saveSnapshot(prop, inventory, store)
    });
    res.set('Cache-Control', 'private, no-store').json(out);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('inventoryUnits failed:', err);
    res.status(status).json({ error: status >= 500 && !err.status ? 'Internal error' : err.message });
  }
});

exports.inventorySnapshots = onSchedule({
  schedule: '0 5 * * *',
  timeZone: 'Asia/Dubai',
  region: 'europe-west1',
  secrets: [ACCESS_IDS],
  timeoutSeconds: 300,
  memory: '256MiB',
  retryCount: 2
}, async () => {
  const snap = await db.collection('inventory_properties').get();
  const props = snap.docs.map(d => ({ ...d.data(), id: d.id }));
  const results = await refreshAll(props, (prop) => loadInventory(prop, { accessIds, fetchImpl: fetch }), store);
  console.log('inventory snapshots:', JSON.stringify(results));
  // Fail the run so it is retried and shows up as an error in the logs.
  if (Object.values(results).some(r => r.startsWith('failed'))) throw new Error('Some snapshots were not refreshed');
});


// ── Service Bookings ticket snapshot ──────────────────────────────
// The file stays a bare JSON array so service-bookings.html keeps reading it
// exactly as it reads a manual upload. Everything about the run (when, how,
// how many) lives in the status doc and in the object's own `updated` stamp.
const TICKETS_PATH = 'private/tickets.json';
const TICKETS_ORG = 'alghurair';          // key in the EQARCOM_ACCESS_IDS secret
const TICKETS_STATUS = 'system/tickets_snapshot';
const ROOT_ADMIN = 'abbas.hayat@al-ghurair.com';
const STALE_RUN_MS = 1800 * 1000 + 60000; // the refresh timeout, plus a minute
// A scheduled function is killed at 540s with no chance to tidy up. Measured
// full rebuilds have taken 93s and 333s on the same data, so the margin is
// real but not generous: stop pulling at 400s, leaving time to fall back to a
// cheap incremental run and still write something.
const SCHEDULED_BUDGET_MS = 400 * 1000;

const ticketsStore = () => jsonStore(
  admin.storage().bucket('eqarcom-dashboard.firebasestorage.app'),
  TICKETS_PATH, { gzip: true }
);

/**
 * One snapshot run. `mode` is 'full' (every month since the coverage start) or
 * 'incremental' (a trailing window merged into the saved copy).
 *
 * The previous row count comes from the status doc rather than from reading the
 * file, so a full rebuild never has to download and parse 30-odd MB of JSON
 * just to sanity-check its own size.
 */
async function runTicketsSnapshot(requestedMode, deadline = Infinity) {
  let mode = requestedMode;
  const statusRef = db.doc(TICKETS_STATUS);
  const log = (msg) => console.log(`tickets[${mode}]: ${msg}`);
  const accessId = (accessIds() || {})[TICKETS_ORG];
  if (!accessId) throw new Error(`No EQARCOM access id for "${TICKETS_ORG}" in the secret`);

  const before = (await statusRef.get()).data() || {};

  // The very first run must rebuild, whatever the schedule says: until this
  // system has written the file, the saved copy is the last manual upload and
  // merging into it would leave a half paid-only, half complete hybrid.
  const resolved = resolveMode(mode, before);
  if (resolved.mode !== mode) {
    log(`rebuilding instead of merging: ${resolved.reason}`);
    mode = resolved.mode;
  }

  await statusRef.set({
    status: 'running', mode,
    startedAt: new Date().toISOString(),
    finishedAt: null, error: null
  }, { merge: true });

  try {
    const store = ticketsStore();
    const existing = mode === 'incremental' ? await store.read() : null;
    if (mode === 'incremental' && !Array.isArray(existing)) {
      // Nothing saved yet (or it is unreadable): a trailing window would leave
      // most of the year missing, so build the whole thing instead.
      log('no readable snapshot to merge into; falling back to a full rebuild');
      return await runTicketsSnapshot('full');
    }

    const snap = await buildSnapshot({
      accessId, mode, existing, fetchImpl: fetch, log, deadline,
      today: new Date().toISOString().slice(0, 10)
    });

    const oldCount = Array.isArray(existing) ? existing.length : (before.rows || 0);
    const skip = tooFewToReplace(snap.tickets.length, oldCount);
    if (skip) {
      // Let the catch below record it, so the status doc keeps this wording
      // rather than a second, vaguer message overwriting it.
      log(`kept the saved copy: ${snap.tickets.length} rows now, ${oldCount} saved (${skip})`);
      throw new Error(
        `Refused to replace ${oldCount} saved tickets with ${snap.tickets.length} (${skip}). `
        + 'The saved snapshot is unchanged.'
      );
    }

    const { bytes, raw } = await store.write(snap.tickets);
    log(`wrote ${snap.tickets.length} tickets (${(raw / 1048576).toFixed(1)} MB raw, `
      + `${(bytes / 1048576).toFixed(1)} MB gzipped) from ${snap.chunks} chunk(s)`);

    await statusRef.set({
      status: 'done', mode,
      finishedAt: new Date().toISOString(),
      rows: snap.tickets.length,
      bytes, coverage: snap.coverage, error: null
    }, { merge: true });

    return { rows: snap.tickets.length, bytes, mode };
  } catch (err) {
    await statusRef.set({
      status: 'failed', finishedAt: new Date().toISOString(), error: String(err.message || err)
    }, { merge: true }).catch(() => {});
    throw err;
  }
}

exports.ticketsSnapshot = onSchedule({
  schedule: '30 5 * * *',          // after inventorySnapshots, same window
  timeZone: 'Asia/Dubai',
  region: 'europe-west1',
  secrets: [ACCESS_IDS],
  timeoutSeconds: 540,             // the ceiling for a scheduled function
  memory: '512MiB',                // a year of tickets is ~32 MB of JSON
  retryCount: 1
}, async () => {
  // Sunday rebuilds the lot. The API filters on Slot Date, so an older ticket
  // that changed this week never shows up in a trailing window; only a full
  // rebuild reconciles those and drops tickets that no longer exist.
  const wantsFull = new Date().getUTCDay() === 0;
  const deadline = Date.now() + SCHEDULED_BUDGET_MS;

  let out;
  if (wantsFull) {
    try {
      out = await runTicketsSnapshot('full', deadline);
    } catch (err) {
      if (!(err instanceof BudgetError)) throw err;
      // The API was too slow for a rebuild today. Do the cheap run instead so
      // the day still refreshes, and let next Sunday reconcile. An admin can
      // force a rebuild any time from the page, which has a 30-minute budget.
      console.warn('tickets: full rebuild ran out of time; falling back to incremental');
      // The fallback gets a budget too. On a first run resolveMode will force
      // this back to a rebuild — which would also be too slow — so it has to
      // be able to give up rather than be killed mid-write at 540s.
      out = await runTicketsSnapshot('incremental', Date.now() + 110 * 1000);
    }
  } else {
    out = await runTicketsSnapshot('incremental', deadline);
  }
  console.log('tickets snapshot:', JSON.stringify(out));
});

exports.ticketsRefresh = onRequest({
  region: 'europe-west1',
  secrets: [ACCESS_IDS],
  cors: ['https://eqdashboards.com', 'https://www.eqdashboards.com', 'http://localhost:8765', 'http://127.0.0.1:8765'],
  maxInstances: 1,                 // one rebuild at a time, whoever asks
  timeoutSeconds: 1800,
  memory: '512MiB'
}, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    const m = /^Bearer (.+)$/.exec(req.get('Authorization') || '');
    if (!m) throw Object.assign(new Error('Sign in required'), { status: 401 });
    let decoded;
    try { decoded = await admin.auth().verifyIdToken(m[1], true); }
    catch (e) { throw Object.assign(new Error('Sign in required'), { status: 401 }); }

    const email = String(decoded.email || '').toLowerCase();
    const snap = await db.doc('users/' + email).get();
    const user = snap.exists ? snap.data() : null;
    const isAdmin = email === ROOT_ADMIN
      || (user && user.enabled === true && user.isAdmin === true);
    // Refreshing costs several minutes of API calls, so it is admins only.
    if (!isAdmin) throw Object.assign(new Error('Admins only'), { status: 403 });

    // One rebuild at a time. A run whose instance was killed leaves the doc
    // saying "running" with nobody working, so anything older than the
    // function's own timeout is treated as dead rather than blocking every
    // later refresh.
    const state = (await db.doc(TICKETS_STATUS).get()).data() || {};
    const startedAt = Date.parse(state.startedAt || '');
    const stale = !startedAt || (Date.now() - startedAt) > STALE_RUN_MS;
    if (state.status === 'running' && !stale) {
      res.status(202).json({ started: false, status: 'running', startedAt: state.startedAt || null });
      return;
    }

    // The response is deliberately held until the rebuild finishes. Cloud Run
    // only guarantees CPU while a request is being handled, so answering first
    // and working afterwards can get the run throttled half-way. The page does
    // not await this call — it starts polling the status doc instead — so a
    // request open for several minutes costs the user nothing.
    const out = await runTicketsSnapshot('full');
    res.status(200).json({ started: true, status: 'done', ...out });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('ticketsRefresh failed:', err);
    if (!res.headersSent) {
      res.status(status).json({ error: status >= 500 && !err.status ? 'Internal error' : err.message });
    }
  }
});

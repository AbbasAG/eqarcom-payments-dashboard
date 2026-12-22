// Firebase Cloud Functions for eqdashboards.com.
//
// inventoryUnits — live unit list for the owner-facing /inventory page.
//   GET https://europe-west1-eqarcom-dashboard.cloudfunctions.net/inventoryUnits?property=<id>
//   Authorization: Bearer <Firebase ID token>
// inventorySnapshots — once a day, refreshes the saved copy of every property
//   (see snapshot.js), so the page's fallback is at most about a day old.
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
const { saveSnapshot, refreshAll, storageStore } = require('./snapshot');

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

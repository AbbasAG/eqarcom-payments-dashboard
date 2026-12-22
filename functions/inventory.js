// Core of the live Unit Inventory endpoint, kept free of Firebase imports so
// it can be tested on its own. index.js wires it to Firebase.
//
// Flow: verify the caller → check users/{email} allows this property →
// fetch getAllUnits for the property's organisation (cached briefly) →
// keep only that property's rows → return the same shape as the
// private/inventory/{id}/units.json backup file.

const BASE = 'https://integration.eqarcom.ae/api/v1/open-apis';
const CACHE_MS = 5 * 60 * 1000;
const SAVE_WAIT_MS = 5000;
const cache = new Map(); // org -> { at, rows }

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Mirrors hasInventoryProperty() in storage.rules. Non-admins also need a
// verified email: otherwise whoever first sets a password for an invited
// address (before the real owner) would inherit that owner's property.
function canSee(user, propId, emailVerified) {
  if (!user || user.enabled !== true) return false;
  if (user.isAdmin === true) return true;
  return emailVerified === true
    && user.unitInventory === true
    && Array.isArray(user.inventoryProperties)
    && user.inventoryProperties.includes(propId);
}

async function fetchAllUnits(org, accessId, fetchImpl = fetch, now = Date.now()) {
  const hit = cache.get(org);
  if (hit && now - hit.at < CACHE_MS) return hit;
  const resp = await fetchImpl(BASE + '/getAllUnits', {
    headers: { accessid: accessId },
    signal: AbortSignal.timeout(45000)
  });
  if (!resp.ok) throw new HttpError(502, 'EQARCOM API returned HTTP ' + resp.status);
  const json = await resp.json();
  if (!json || json.success !== true || !Array.isArray(json.result)) {
    throw new HttpError(502, 'EQARCOM API returned an unexpected response');
  }
  const entry = { at: now, rows: json.result };
  cache.set(org, entry);
  return entry;
}

function num(v) {
  if (v === '' || v == null) return null;
  const n = Number(String(v).replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

// Same mapping as buildInventory() in admin.html (the manual-upload backup).
function buildInventory(rows, prop, fetchedAt) {
  const want = String(prop.sourceName || prop.name).trim().toLowerCase();
  const mine = rows.filter(r => String(r['Property Name'] || '').trim().toLowerCase() === want);
  const rentKeys = ['Rent(1 Inst.)', 'Rent(2 Inst.)', 'Rent(3 Inst.)', 'Rent(4 Inst.)', 'Rent(6 Inst.)', 'Rent(12 Inst.)'];
  const units = mine.map(r => {
    const code = String(r['Unit Number'] || '').trim();
    const parts = code.split('-');
    const rents = {};
    rentKeys.forEach(k => {
      const v = num(r[k]);
      if (v != null) rents[k.replace('Rent(', '').replace(' Inst.)', ' cheque' + (k === 'Rent(1 Inst.)' ? '' : 's'))] = v;
    });
    return {
      unit: code,
      floor: parts.length >= 3 ? parts[1] : '',
      type: r['Unit Type'] || '',
      layout: r['Number Of Beds'] || '',
      status: r['Status'] || '',
      area: num(r['Built-up Area']),
      plotArea: num(r['Plot Area']),
      rate: num(r['Approved Rate']),
      rents: Object.keys(rents).length ? rents : null
    };
  });
  return {
    property: { id: prop.id, name: prop.name, location: prop.location || (mine[0] && mine[0]['Location']) || '' },
    source: 'EQARCOM getAllUnits (live)',
    live: true,
    generatedAt: new Date(fetchedAt).toISOString(),
    units
  };
}

// Live units for one property (no access check: callers do that first).
async function loadInventory(prop, deps) {
  const org = prop.apiOrg || 'eqarat';
  const accessId = (deps.accessIds() || {})[org];
  if (!accessId) throw new HttpError(500, 'Live data is not configured for this property');
  const { at, rows } = await fetchAllUnits(org, accessId, deps.fetchImpl);
  const out = buildInventory(rows, prop, at);
  if (!out.units.length) throw new HttpError(404, 'No units found for this property in EQARCOM');
  return out;
}

/**
 * deps: { verifyToken(token) → {email}, getUser(email) → doc|null,
 *         getProperty(id) → doc|null, accessIds() → {org: accessId}, fetchImpl,
 *         saveSnapshot(prop, inventory) (optional) }
 */
async function handle(authHeader, propId, deps) {
  const m = /^Bearer (.+)$/.exec(authHeader || '');
  if (!m) throw new HttpError(401, 'Sign in required');
  let decoded;
  try { decoded = await deps.verifyToken(m[1]); } catch (e) { throw new HttpError(401, 'Sign in required'); }
  const email = String(decoded.email || '').toLowerCase();
  if (!email) throw new HttpError(401, 'Sign in required');

  propId = String(propId || '');
  if (!/^[a-z0-9-]{1,40}$/.test(propId)) throw new HttpError(400, 'Unknown property');

  const [user, prop] = await Promise.all([deps.getUser(email), deps.getProperty(propId)]);
  // Access is checked before the property is looked up, so an unassigned
  // property id gets the same 403 whether or not it exists (no probing).
  if (!canSee(user, propId, decoded.email_verified === true)) throw new HttpError(403, 'No access to this property');
  if (!prop) throw new HttpError(404, 'Unknown property');

  const live = { ...prop, id: propId };
  const out = await loadInventory(live, deps);
  if (deps.saveSnapshot) {
    // A failed or slow save must never cost the user their live data.
    let timer;
    const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timed out')), SAVE_WAIT_MS); });
    try { await Promise.race([deps.saveSnapshot(live, out), limit]); }
    catch (err) { console.error('snapshot not saved for ' + propId + ':', err.message); }
    finally { clearTimeout(timer); }
  }
  return out;
}

module.exports = { handle, loadInventory, buildInventory, canSee, HttpError, _cache: cache };

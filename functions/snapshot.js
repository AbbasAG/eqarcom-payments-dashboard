// Last-good copy of each property's units, kept free of Firebase imports so
// it can be tested on its own. index.js wires it to Cloud Storage.
//
// The copy goes to private/inventory/{id}/units.json, the file the page
// already falls back to when the live call fails. storage.rules decide who
// can read it, and it only ever holds that one property's units.
//
// store: { read(propId) → object|null (null = no file yet), write(propId, object) }

const MIN_KEEP_RATIO = 0.5; // fewer than half the saved units looks like a partial response
const saved = new Map();    // propId -> generatedAt already handled by this instance

/** Returns 'saved', or the reason nothing was written. Throws on storage errors. */
async function saveSnapshot(prop, inventory, store) {
  if (!inventory.units.length) return 'empty';
  if (saved.get(prop.id) === inventory.generatedAt) return 'already-saved';

  const sourceName = String(prop.sourceName || prop.name);
  const old = await store.read(prop.id);
  // Compare only with a copy of the same EQARCOM property: after a corrected
  // sourceName the old copy is the wrong building and must be replaced.
  // Manual uploads carry no sourceName and are treated as the same one.
  if (old && Array.isArray(old.units) && (!old.sourceName || old.sourceName === sourceName)) {
    if (Date.parse(old.generatedAt) >= Date.parse(inventory.generatedAt)) return 'older';
    if (inventory.units.length < old.units.length * MIN_KEEP_RATIO) {
      console.warn(`snapshot kept for ${prop.id}: ${inventory.units.length} units now, ${old.units.length} saved`);
      return 'too-few';
    }
  }
  await store.write(prop.id, {
    ...inventory, live: false, source: 'EQARCOM getAllUnits (saved copy)', sourceName
  });
  saved.set(prop.id, inventory.generatedAt);
  return 'saved';
}

/** Daily job: refresh every property's copy. One failure doesn't stop the rest. */
async function refreshAll(props, loadInventory, store) {
  const results = {};
  for (const prop of props) {
    try { results[prop.id] = await saveSnapshot(prop, await loadInventory(prop), store); }
    catch (err) { results[prop.id] = 'failed: ' + err.message; }
  }
  return results;
}

/** store backed by a Cloud Storage bucket (firebase-admin). */
function storageStore(bucket) {
  const file = (id) => bucket.file('private/inventory/' + id + '/units.json');
  return {
    read: async (id) => {
      let buf;
      try { [buf] = await file(id).download(); }
      catch (err) { if (err.code === 404) return null; throw err; }
      try { return JSON.parse(buf.toString('utf8')); } catch (err) { return null; } // unreadable: replace it
    },
    write: (id, data) => file(id).save(JSON.stringify(data), {
      resumable: false,
      contentType: 'application/json',
      metadata: { cacheControl: 'private, no-store' }
    })
  };
}

module.exports = { saveSnapshot, refreshAll, storageStore, _saved: saved };

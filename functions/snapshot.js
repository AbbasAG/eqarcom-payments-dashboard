// Last-good copy of each property's units, kept free of Firebase imports so
// it can be tested on its own. index.js wires it to Cloud Storage.
//
// The copy goes to private/inventory/{id}/units.json, the file the page
// already falls back to when the live call fails. storage.rules decide who
// can read it, and it only ever holds that one property's units.
//
// store: { read(propId) → object|null (null = no file yet), write(propId, object) }

const zlib = require('node:zlib');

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

/**
 * A JSON file in Cloud Storage at a fixed path, optionally gzipped.
 *
 * Tickets are stored gzipped: the Service Bookings snapshot is ~32 MB of JSON
 * but ~3 MB compressed, and the browser decodes Content-Encoding: gzip itself,
 * so the page needs no change. Reads tolerate either form — a file written by
 * the manual admin upload is not compressed.
 *
 * read(path) resolves to null when the file is not there yet.
 */
function jsonStore(bucket, path, { gzip = false } = {}) {
  const file = () => bucket.file(path);
  return {
    path,
    read: async () => {
      let buf;
      try { [buf] = await file().download(); }
      catch (err) { if (err.code === 404) return null; throw err; }
      // download() normally transcodes gzip away; if it did not, do it here.
      if (buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b) {
        try { buf = zlib.gunzipSync(buf); } catch (err) { return null; }
      }
      try { return JSON.parse(buf.toString('utf8')); } catch (err) { return null; }
    },
    write: async (data) => {
      const json = JSON.stringify(data);
      const body = gzip ? zlib.gzipSync(json, { level: 9 }) : Buffer.from(json, 'utf8');
      await file().save(body, {
        resumable: false,
        contentType: 'application/json',
        ...(gzip ? { gzip: false } : {}),
        metadata: {
          cacheControl: 'private, no-store',
          ...(gzip ? { contentEncoding: 'gzip' } : {})
        }
      });
      return { bytes: body.length, raw: Buffer.byteLength(json) };
    }
  };
}

/**
 * Shared "don't replace good data with bad" check, the same rule saveSnapshot
 * applies to units. Returns a reason to skip the write, or null to go ahead.
 */
function tooFewToReplace(freshCount, oldCount) {
  if (!freshCount) return 'empty';
  if (oldCount && freshCount < oldCount * MIN_KEEP_RATIO) return 'too-few';
  return null;
}

module.exports = {
  saveSnapshot, refreshAll, storageStore, jsonStore, tooFewToReplace,
  MIN_KEEP_RATIO, _saved: saved
};

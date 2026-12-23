// Security tests for firestore.rules + storage.rules, run against the local
// Firebase emulators with a demo project (no real data, nothing deployed):
//   cd security-tests && npm install && npm test
// Focus: an external owner can never reach another property, another user's
// record, the client/property registries, or the internal extracts.
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, getDocs, setDoc, updateDoc, collection } from 'firebase/firestore';
import { ref, getBytes, uploadString } from 'firebase/storage';

const ADMIN = 'abbas.hayat@al-ghurair.com';
const env = await initializeTestEnvironment({
  projectId: 'demo-eqdashboards',
  firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 8080 },
  storage: { rules: readFileSync(new URL('../storage.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 9199 }
});

// ── Seed (rules off) ──
await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  const users = {
    [ADMIN]: { email: ADMIN, enabled: true, isAdmin: true },
    // External owner saved WITHOUT payments/serviceBookings fields on purpose:
    // those default to ON for internal users, the external flag must block them.
    'owner@ifza.test': { email: 'owner@ifza.test', enabled: true, external: true, unitInventory: true, inventoryProperties: ['ifza-tower'], registered: false },
    'owner@jvc.test':  { email: 'owner@jvc.test',  enabled: true, external: true, unitInventory: true, inventoryProperties: ['jvc-10c'] },
    // Internal users as admin.html creates them (every switch present).
    'staff@eq.test':   { email: 'staff@eq.test', enabled: true, isAdmin: false, payments: true, serviceBookings: true, managementDashboard: true, managementOrgs: ['eqarat'] },
    'plain@eq.test':   { email: 'plain@eq.test', enabled: true, isAdmin: false, payments: false, serviceBookings: false, managementDashboard: false },
    // A legacy record missing the switches: must stay locked out (no widening).
    'legacy@eq.test':  { email: 'legacy@eq.test', enabled: true }
  };
  for (const [id, d] of Object.entries(users)) await setDoc(doc(db, 'users', id), d);
  await setDoc(doc(db, 'inventory_properties', 'ifza-tower'), { id: 'ifza-tower', name: 'IFZA Tower', apiOrg: 'eqarat' });
  await setDoc(doc(db, 'inventory_properties', 'jvc-10c'), { id: 'jvc-10c', name: 'JVC 10C', apiOrg: 'eqarat' });
  await setDoc(doc(db, 'management_orgs', 'eqarat'), { id: 'eqarat', name: 'Eqarat' });
  await setDoc(doc(db, 'system', 'tickets_snapshot'), { status: 'done', rows: 37052, mode: 'full' });
  const st = ctx.storage();
  for (const p of ['private/inventory/ifza-tower/units.json', 'private/inventory/jvc-10c/units.json',
                   'private/data.json', 'private/tickets.json', 'private/overview/eqarat/data.json']) {
    await uploadString(ref(st, p), '{}', 'raw', { contentType: 'application/json' });
  }
});

const as = (email, verified) => env.authenticatedContext(email.replace(/\W/g, '_'), { email, email_verified: verified });
const anon = env.unauthenticatedContext();
let failed = 0, passed = 0;
async function t(label, p) {
  try { await p; passed++; console.log('PASS  ' + label); }
  catch (e) { failed++; console.log('FAIL  ' + label + '\n      ' + (e.message || e)); }
}

const ownerV = as('owner@ifza.test', true), ownerU = as('owner@ifza.test', false);
const staff = as('staff@eq.test', false), plain = as('plain@eq.test', false), admin = as(ADMIN, false);
const fs = c => c.firestore(), st = c => c.storage();

// ── IFZA owner, verified ──
await t('owner reads own user record',                assertSucceeds(getDoc(doc(fs(ownerV), 'users', 'owner@ifza.test'))));
await t('owner cannot read another user record',      assertFails(getDoc(doc(fs(ownerV), 'users', 'owner@jvc.test'))));
await t('owner cannot read admin record',             assertFails(getDoc(doc(fs(ownerV), 'users', ADMIN))));
await t('owner cannot list users',                    assertFails(getDocs(collection(fs(ownerV), 'users'))));
await t('owner reads own property registry entry',    assertSucceeds(getDoc(doc(fs(ownerV), 'inventory_properties', 'ifza-tower'))));
await t('owner cannot read other property entry',     assertFails(getDoc(doc(fs(ownerV), 'inventory_properties', 'jvc-10c'))));
await t('owner cannot list properties',               assertFails(getDocs(collection(fs(ownerV), 'inventory_properties'))));
await t('owner cannot list client organisations',     assertFails(getDocs(collection(fs(ownerV), 'management_orgs'))));
await t('owner cannot add a property to own list',    assertFails(updateDoc(doc(fs(ownerV), 'users', 'owner@ifza.test'), { inventoryProperties: ['ifza-tower', 'jvc-10c'] })));
await t('owner cannot drop the external flag',        assertFails(updateDoc(doc(fs(ownerV), 'users', 'owner@ifza.test'), { external: false })));
await t('owner cannot grant self payments',           assertFails(updateDoc(doc(fs(ownerV), 'users', 'owner@ifza.test'), { payments: true })));
await t('owner can stamp lastVisited',                assertSucceeds(updateDoc(doc(fs(ownerV), 'users', 'owner@ifza.test'), { lastVisited: 'x' })));
await t('owner cannot create a property',             assertFails(setDoc(doc(fs(ownerV), 'inventory_properties', 'evil'), { name: 'x' })));
await t('owner reads own units backup',               assertSucceeds(getBytes(ref(st(ownerV), 'private/inventory/ifza-tower/units.json'))));
await t('owner cannot read other property units',     assertFails(getBytes(ref(st(ownerV), 'private/inventory/jvc-10c/units.json'))));
await t('owner cannot read payments extract',         assertFails(getBytes(ref(st(ownerV), 'private/data.json'))));
await t('owner cannot read tickets extract',          assertFails(getBytes(ref(st(ownerV), 'private/tickets.json'))));
await t('owner cannot read management overview',      assertFails(getBytes(ref(st(ownerV), 'private/overview/eqarat/data.json'))));
await t('owner cannot overwrite own units file',      assertFails(uploadString(ref(st(ownerV), 'private/inventory/ifza-tower/units.json'), '{}', 'raw', { contentType: 'application/json' })));

// ── Same email, NOT verified (someone who set the password first) ──
await t('unverified: cannot read the invited record', assertFails(getDoc(doc(fs(ownerU), 'users', 'owner@ifza.test'))));
await t('unverified: cannot read property entry',     assertFails(getDoc(doc(fs(ownerU), 'inventory_properties', 'ifza-tower'))));
await t('unverified: cannot read units backup',       assertFails(getBytes(ref(st(ownerU), 'private/inventory/ifza-tower/units.json'))));
await t('unverified: can mark invitation used (setup)', assertSucceeds(updateDoc(doc(fs(ownerU), 'users', 'owner@ifza.test'), { registered: true, uid: 'owner_ifza_test' })));

// ── Signed out ──
await t('signed out: cannot read any user record',    assertFails(getDoc(doc(fs(anon), 'users', 'owner@ifza.test'))));
await t('signed out: cannot read property entry',     assertFails(getDoc(doc(fs(anon), 'inventory_properties', 'ifza-tower'))));
await t('signed out: cannot read units backup',       assertFails(getBytes(ref(st(anon), 'private/inventory/ifza-tower/units.json'))));

// ── Internal users keep working ──
await t('staff reads own record (unverified OK)',     assertSucceeds(getDoc(doc(fs(staff), 'users', 'staff@eq.test'))));
await t('staff with overview lists organisations',    assertSucceeds(getDocs(collection(fs(staff), 'management_orgs'))));
await t('staff reads payments',          assertSucceeds(getBytes(ref(st(staff), 'private/data.json'))));
await t('staff reads assigned overview',              assertSucceeds(getBytes(ref(st(staff), 'private/overview/eqarat/data.json'))));
await t('staff without inventory: no units',          assertFails(getBytes(ref(st(staff), 'private/inventory/ifza-tower/units.json'))));
await t('plain user cannot read payments',           assertFails(getBytes(ref(st(plain), 'private/data.json'))));
await t('legacy record without switches: no payments', assertFails(getBytes(ref(st(as('legacy@eq.test', false)), 'private/data.json'))));
await t('plain user cannot list organisations',       assertFails(getDocs(collection(fs(plain), 'management_orgs'))));

// ── Admin ──
await t('admin lists users',                          assertSucceeds(getDocs(collection(fs(admin), 'users'))));
await t('admin lists properties',                     assertSucceeds(getDocs(collection(fs(admin), 'inventory_properties'))));
await t('admin reads any units file',                 assertSucceeds(getBytes(ref(st(admin), 'private/inventory/jvc-10c/units.json'))));
await t('admin uploads units file',                   assertSucceeds(uploadString(ref(st(admin), 'private/inventory/ifza-tower/units.json'), '{}', 'raw', { contentType: 'application/json' })));

// ── Ticket snapshot: the file stays readable, its status does not ──
// The snapshot replaces a manual upload, so a Service Bookings user must still
// be able to read it, and everyone else must still be shut out.
await t('staff with bookings reads tickets',          assertSucceeds(getBytes(ref(st(staff), 'private/tickets.json'))));
await t('plain user cannot read tickets',             assertFails(getBytes(ref(st(plain), 'private/tickets.json'))));
await t('legacy record cannot read tickets',          assertFails(getBytes(ref(st(as('legacy@eq.test', false)), 'private/tickets.json'))));
await t('signed out: cannot read tickets',            assertFails(getBytes(ref(st(anon), 'private/tickets.json'))));
await t('admin reads tickets',                        assertSucceeds(getBytes(ref(st(admin), 'private/tickets.json'))));

// Status carries error text and run internals: admins only, and nobody writes it.
await t('admin reads snapshot status',                assertSucceeds(getDoc(doc(fs(admin), 'system', 'tickets_snapshot'))));
await t('staff cannot read snapshot status',          assertFails(getDoc(doc(fs(staff), 'system', 'tickets_snapshot'))));
await t('owner cannot read snapshot status',          assertFails(getDoc(doc(fs(ownerV), 'system', 'tickets_snapshot'))));
await t('signed out: cannot read snapshot status',    assertFails(getDoc(doc(fs(anon), 'system', 'tickets_snapshot'))));
await t('admin cannot write snapshot status',         assertFails(setDoc(doc(fs(admin), 'system', 'tickets_snapshot'), { status: 'done' })));
await t('staff cannot write snapshot status',         assertFails(setDoc(doc(fs(staff), 'system', 'tickets_snapshot'), { status: 'done' })));
await t('nobody can read another system doc',         assertFails(getDoc(doc(fs(admin), 'system', 'anything_else'))));

// A tenant phone number must not be uploadable in a ticket file by a non-admin.
await t('staff cannot upload tickets',                assertFails(uploadString(ref(st(staff), 'private/tickets.json'), '[]', 'raw', { contentType: 'application/json' })));
await t('admin uploads tickets',                      assertSucceeds(uploadString(ref(st(admin), 'private/tickets.json'), '[]', 'raw', { contentType: 'application/json' })));

await env.cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

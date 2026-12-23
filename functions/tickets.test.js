// Unit tests for the ticket snapshot core. No Firebase, no network.
//   node --test functions/
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSnapshot, monthChunks, incrementalWindow, horizon, fetchChunk, fetchRange,
  mergeTickets, trimTicket, sortBySlotDate, TICKET_FIELDS, COVERAGE_START,
  LOOKAHEAD_DAYS, BudgetError, resolveMode,
  DEFAULT_CONCURRENCY, CHUNK_ATTEMPTS, RETRY_BACKOFF_MS
} = require('./tickets');

// ── helpers ───────────────────────────────────────────────────────
const ok = (result) => ({
  ok: true, status: 201, json: async () => ({ success: true, result })
});
const row = (no, extra = {}) => ({ 'Ticket No': no, 'Slot Date': '2026-06-15', ...extra });

// ── monthChunks ───────────────────────────────────────────────────
test('monthChunks splits on month boundaries', () => {
  assert.deepEqual(monthChunks('2026-01-01', '2026-03-31'), [
    { start: '2026-01-01', end: '2026-01-31' },
    { start: '2026-02-01', end: '2026-02-28' },
    { start: '2026-03-01', end: '2026-03-31' }
  ]);
});

test('monthChunks handles February in a leap year', () => {
  const feb = monthChunks('2028-02-01', '2028-03-01');
  assert.deepEqual(feb[0], { start: '2028-02-01', end: '2028-02-29' });
});

test('monthChunks ends the last window at `to`, not the month end', () => {
  const c = monthChunks('2026-11-01', '2026-12-23');
  assert.equal(c.length, 2);
  assert.deepEqual(c[1], { start: '2026-12-01', end: '2026-12-23' });
});

test('monthChunks starts mid-month without padding backwards', () => {
  const c = monthChunks('2026-01-15', '2026-02-10');
  assert.deepEqual(c, [
    { start: '2026-01-15', end: '2026-01-31' },
    { start: '2026-02-01', end: '2026-02-10' }
  ]);
});

test('monthChunks covers a single day, and nothing for a reversed range', () => {
  assert.deepEqual(monthChunks('2026-05-05', '2026-05-05'), [{ start: '2026-05-05', end: '2026-05-05' }]);
  assert.deepEqual(monthChunks('2026-05-05', '2026-05-04'), []);
});

test('monthChunks spans a year boundary', () => {
  const c = monthChunks('2026-12-01', '2027-01-15');
  assert.deepEqual(c, [
    { start: '2026-12-01', end: '2026-12-31' },
    { start: '2027-01-01', end: '2027-01-15' }
  ]);
});

test('a full year from the coverage start is 12 chunks', () => {
  assert.equal(monthChunks(COVERAGE_START, '2026-12-23').length, 12);
});

// ── incrementalWindow ─────────────────────────────────────────────
test('incrementalWindow looks back the given number of days', () => {
  assert.deepEqual(incrementalWindow('2026-12-23', 45, 0), { start: '2026-11-08', end: '2026-12-23' });
});

test('incrementalWindow never reaches before the coverage start', () => {
  assert.deepEqual(incrementalWindow('2026-01-10', 45, 0), { start: COVERAGE_START, end: '2026-01-10' });
});

// ── look-ahead ────────────────────────────────────────────────────
// Slot Date is the appointment, so work booked for next week is dated in the
// future. Stopping at today would leave those tickets out of the file entirely.
test('horizon reaches past today by the look-ahead', () => {
  assert.equal(LOOKAHEAD_DAYS, 60);
  assert.equal(horizon('2026-12-23'), '2027-02-21');
});

test('a full build asks for appointments already booked ahead', async () => {
  const seen = [];
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'full',
    fetchImpl: async (url) => { seen.push(url.match(/endDate=(\S+?)$/)[1]); return ok([]); }
  });
  assert.equal(snap.coverage.end, '2027-02-21');
  assert.equal(seen[seen.length - 1], '2027-02-21', 'the last chunk should end at the horizon');
});

test('an incremental build also covers the booked-ahead window', async () => {
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'incremental', existing: [],
    fetchImpl: async () => ok([])
  });
  assert.deepEqual(snap.coverage.refreshed, { start: '2026-11-08', end: '2027-02-21' });
});

// ── trimTicket ────────────────────────────────────────────────────
test('trimTicket emits exactly the 35 stored fields, in order', () => {
  const out = trimTicket({ 'Ticket No': 'SR-1', 'Tenant Mobile': '0500000000' });
  assert.equal(TICKET_FIELDS.length, 35);
  assert.deepEqual(Object.keys(out), TICKET_FIELDS);
});

test('trimTicket never carries a tenant phone number', () => {
  const out = trimTicket({ 'Ticket No': 'SR-1', 'Tenant Mobile': '0500000000', 'Tenant Name': 'A Tenant' });
  assert.equal('Tenant Mobile' in out, false);
  assert.equal(out['Tenant Name'], 'A Tenant');
});

test('trimTicket drops the verbose columns the page never reads', () => {
  const out = trimTicket({ 'Ticket No': 'SR-1', Comments: 'x', Review: 'y', 'Closing Comments': 'z' });
  for (const f of ['Comments', 'Review', 'Closing Comments', 'Requested By', 'Recurrence']) {
    assert.equal(f in out, false, `${f} should not be stored`);
  }
});

test('trimTicket formats dates as DD-MM-YYYY, dropping any time part', () => {
  const out = trimTicket({ 'Ticket No': 'SR-1', 'Slot Date': '2026-12-23T09:30:00', 'Closed Date': '2026-01-05' });
  assert.equal(out['Slot Date'], '23-12-2026');
  assert.equal(out['Closed Date'], '05-01-2026');
});

test('trimTicket keeps the calendar day whatever the time part says', () => {
  // A late-evening slot must not roll to the next day, nor an early one back.
  assert.equal(trimTicket({ 'Slot Date': '2026-12-23T23:45:00' })['Slot Date'], '23-12-2026');
  assert.equal(trimTicket({ 'Slot Date': '2026-12-23T00:15:00' })['Slot Date'], '23-12-2026');
});

test('trimTicket makes numerics numbers and blanks empty strings', () => {
  const out = trimTicket({ 'Ticket No': 'SR-1', 'Final Amount (AED)': '1,234.50', Rating: '4', Quantity: '' });
  assert.equal(out['Final Amount (AED)'], 1234.5);
  assert.equal(out.Rating, 4);
  assert.equal(out.Quantity, '');
});

test('trimTicket leaves no null or undefined in the stored row', () => {
  const out = trimTicket({ 'Ticket No': 'SR-1', Property: null, Category: undefined });
  for (const [k, v] of Object.entries(out)) {
    assert.notEqual(v, null, `${k} is null`);
    assert.notEqual(v, undefined, `${k} is undefined`);
  }
});

test('trimTicket trims surrounding whitespace', () => {
  assert.equal(trimTicket({ Property: '  Dunes Village  ' }).Property, 'Dunes Village');
});

test('trimTicket leaves an unparseable date empty rather than guessing', () => {
  assert.equal(trimTicket({ 'Slot Date': 'not a date' })['Slot Date'], '');
});

// ── mergeTickets ──────────────────────────────────────────────────
test('mergeTickets lets the fresh copy win and loses no ticket', () => {
  const existing = [row('SR-1', { Status: 'Open' }), row('SR-2')];
  const fresh = [row('SR-1', { Status: 'Close' }), row('SR-3')];
  const { tickets } = mergeTickets(existing, fresh);
  assert.deepEqual(tickets.map(t => t['Ticket No']).sort(), ['SR-1', 'SR-2', 'SR-3']);
  assert.equal(tickets.find(t => t['Ticket No'] === 'SR-1').Status, 'Close');
});

test('mergeTickets drops rows with no Ticket No instead of duplicating them', () => {
  const { tickets, skipped } = mergeTickets([row('SR-1')], [{ 'Ticket No': '' }, { 'Ticket No': '  ' }]);
  assert.equal(tickets.length, 1);
  assert.equal(skipped, 2);
});

test('mergeTickets treats a null base as an empty one', () => {
  const { tickets } = mergeTickets(null, [row('SR-1')]);
  assert.equal(tickets.length, 1);
});

test('mergeTickets de-duplicates repeats inside one pull', () => {
  const { tickets } = mergeTickets([], [row('SR-1', { Status: 'Open' }), row('SR-1', { Status: 'Close' })]);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].Status, 'Close');
});

// ── sortBySlotDate ────────────────────────────────────────────────
test('sortBySlotDate orders oldest first', () => {
  const sorted = sortBySlotDate([
    { 'Slot Date': '15-06-2026' }, { 'Slot Date': '01-01-2026' }, { 'Slot Date': '23-12-2026' }
  ]);
  assert.deepEqual(sorted.map(t => t['Slot Date']), ['01-01-2026', '15-06-2026', '23-12-2026']);
});

// ── fetchChunk ────────────────────────────────────────────────────
test('fetchChunk returns the result array on success', async () => {
  const rows = await fetchChunk('id', '2026-01-01', '2026-01-31', async () => ok([row('SR-1')]));
  assert.equal(rows.length, 1);
});

test('fetchChunk sends the access id and the date window', async () => {
  let seen;
  await fetchChunk('secret-id', '2026-01-01', '2026-01-31', async (url, opts) => {
    seen = { url, headers: opts.headers };
    return ok([]);
  });
  assert.equal(seen.headers.accessid, 'secret-id');
  assert.match(seen.url, /startDate=2026-01-01/);
  assert.match(seen.url, /endDate=2026-01-31/);
  assert.match(seen.url, /ticketStatus=all/);
});

test('fetchChunk throws on an HTTP error rather than returning nothing', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-01-31', async () => ({ ok: false, status: 400 })),
    /HTTP 400/
  );
});

test('fetchChunk throws when the API reports failure', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-01-31',
      async () => ({ ok: true, json: async () => ({ success: false, error: 'nope' }) })),
    /unexpected response/
  );
});

test('fetchChunk throws when result is not an array', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-01-31',
      async () => ({ ok: true, json: async () => ({ success: true, result: 'oops' }) })),
    /unexpected response/
  );
});

test('fetchChunk reports a network failure as a timeout, not a silent empty', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-01-31', async () => { throw new Error('socket hang up'); }),
    /did not respond/
  );
});

// ── fetchRange ────────────────────────────────────────────────────
test('fetchRange returns every chunk in order', async () => {
  const chunks = monthChunks('2026-01-01', '2026-03-31');
  const rows = await fetchRange('id', chunks, {
    fetchImpl: async (url) => ok([{ 'Ticket No': url.match(/startDate=(\S+?)&/)[1] }])
  });
  assert.deepEqual(rows.map(r => r['Ticket No']), ['2026-01-01', '2026-02-01', '2026-03-01']);
});

test('only the chunk that failed is pulled again, not the whole range', async () => {
  const chunks = monthChunks('2026-01-01', '2026-03-31');
  const pulled = [];
  const paused = [];
  let sawParallel = false;
  let inFlight = 0;
  const rows = await fetchRange('id', chunks, {
    concurrency: 2,
    sleep: async (ms) => { paused.push(ms); },
    fetchImpl: async (url) => {
      const start = url.match(/startDate=(\S+?)&/)[1];
      pulled.push(start);
      inFlight++;
      if (inFlight > 1) sawParallel = true;
      await new Promise(r => setTimeout(r, 1));
      inFlight--;
      // February fails once under load, the way August 2026 did in production.
      if (start === '2026-02-01' && pulled.filter(x => x === start).length === 1) {
        throw new Error("Cannot read properties of undefined (reading 'content-length')");
      }
      return ok([row('SR-' + start)]);
    }
  });
  assert.ok(sawParallel, 'the first pass should still run in parallel');
  assert.equal(pulled.length, 4, 'three chunks plus one retry — not a second full pass');
  assert.equal(pulled.filter(x => x === '2026-02-01').length, 2, 'only February is pulled twice');
  assert.equal(rows.length, 3, 'every chunk is present in the result');
  assert.deepEqual(paused, [RETRY_BACKOFF_MS[0]], 'it waits once, before the retry');
});

test('the good chunks of a failed pass are kept, not discarded', async () => {
  // The whole point of collecting failures: a chunk that succeeded under
  // concurrency is never re-fetched just because a sibling failed.
  const chunks = monthChunks('2026-01-01', '2026-06-30');
  const pulled = [];
  await fetchRange('id', chunks, {
    concurrency: 2,
    sleep: async () => {},
    fetchImpl: async (url) => {
      const start = url.match(/startDate=(\S+?)&/)[1];
      pulled.push(start);
      if (start === '2026-04-01' && pulled.filter(x => x === start).length === 1) {
        throw new Error('503 busy');
      }
      return ok([row('SR-' + start)]);
    }
  });
  assert.equal(pulled.length, 7, 'six chunks and a single retry');
});

test('a chunk is retried up to CHUNK_ATTEMPTS times, then gives up', async () => {
  const paused = [];
  let pulls = 0;
  await assert.rejects(
    () => fetchRange('id', monthChunks('2026-01-01', '2026-02-28'), {
      concurrency: 2,
      sleep: async (ms) => { paused.push(ms); },
      fetchImpl: async (url) => {
        pulls++;
        if (/startDate=2026-02-01/.test(url)) throw new Error('503 still busy');
        return ok([row('SR-1')]);
      }
    }),
    /503 still busy/
  );
  // January once, February on every attempt.
  assert.equal(pulls, 1 + CHUNK_ATTEMPTS, 'it stops after CHUNK_ATTEMPTS tries');
  assert.equal(paused.length, CHUNK_ATTEMPTS - 1, 'one pause before each retry');
  assert.deepEqual(paused, RETRY_BACKOFF_MS, 'the pause lengthens between tries');
});

test('a chunk failing alone is still retried when concurrency is 1', async () => {
  let pulls = 0;
  const rows = await fetchRange('id', monthChunks('2026-01-01', '2026-01-31'), {
    concurrency: 1,
    sleep: async () => {},
    fetchImpl: async () => {
      pulls++;
      if (pulls === 1) throw new Error('503 busy');
      return ok([row('SR-1')]);
    }
  });
  assert.equal(pulls, 2);
  assert.equal(rows.length, 1);
});

test('a retry is not started when the budget will not cover the pause', async () => {
  let slept = false;
  await assert.rejects(
    () => fetchRange('id', monthChunks('2026-01-01', '2026-02-28'), {
      concurrency: 2,
      // Enough time to fetch, never enough to wait out a backoff.
      deadline: 1000,
      now: () => 500,
      sleep: async () => { slept = true; },
      fetchImpl: async (url) => {
        if (/startDate=2026-02-01/.test(url)) throw new Error('503 busy');
        return ok([row('SR-1')]);
      }
    }),
    (err) => err instanceof BudgetError && /before retrying/.test(err.message)
  );
  assert.equal(slept, false, 'it should not burn the remaining budget waiting');
});

test('the default concurrency is 2, after the live August failure at 3', async () => {
  assert.equal(DEFAULT_CONCURRENCY, 2);
});

test('fetchRange gives up when a chunk fails outright', async () => {
  await assert.rejects(
    () => fetchRange('id', monthChunks('2026-01-01', '2026-02-28'), {
      sleep: async () => {},
      fetchImpl: async () => ({ ok: false, status: 500 })
    }),
    /HTTP 500/
  );
});

// ── buildSnapshot ─────────────────────────────────────────────────
test('a full build covers every month from the coverage start', async () => {
  const seen = [];
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'full',
    fetchImpl: async (url) => {
      seen.push(url.match(/startDate=(\S+?)&/)[1]);
      return ok([row('SR-' + seen.length)]);
    }
  });
  assert.equal(snap.chunks, 14, 'Jan-Dec 2026 plus Jan and Feb 2027 for booked-ahead work');
  assert.equal(seen[0], COVERAGE_START);
  assert.equal(snap.tickets.length, 14);
  assert.deepEqual(snap.coverage, { start: COVERAGE_START, end: '2027-02-21' });
});

test('a full build replaces the saved copy, so deleted tickets leave', async () => {
  const existing = [row('GONE-1'), row('GONE-2')];
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-01-31', mode: 'full', existing,
    fetchImpl: async () => ok([row('SR-1')])
  });
  assert.deepEqual(snap.tickets.map(t => t['Ticket No']), ['SR-1']);
});

test('an incremental build merges into the saved copy and keeps older tickets', async () => {
  const existing = [row('OLD-1', { 'Slot Date': '01-02-2026' })];
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'incremental', existing,
    fetchImpl: async () => ok([row('NEW-1', { 'Slot Date': '2026-12-20' })])
  });
  assert.deepEqual(snap.tickets.map(t => t['Ticket No']).sort(), ['NEW-1', 'OLD-1']);
  assert.equal(snap.coverage.start, COVERAGE_START, 'coverage still claims the whole span');
  assert.deepEqual(snap.coverage.refreshed, { start: '2026-11-08', end: '2027-02-21' });
});

test('an incremental build asks only for the trailing window, not the year', async () => {
  const seen = [];
  await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'incremental', existing: [],
    fetchImpl: async (url) => { seen.push(url.match(/startDate=(\S+?)&/)[1]); return ok([]); }
  });
  assert.deepEqual(seen, ['2026-11-08', '2026-12-01', '2027-01-01', '2027-02-01']);
});

test('buildSnapshot stores trimmed rows, not raw API rows', async () => {
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-01-31', mode: 'full',
    fetchImpl: async () => ok([{ 'Ticket No': 'SR-1', 'Tenant Mobile': '0500000000', 'Slot Date': '2026-01-05' }])
  });
  assert.deepEqual(Object.keys(snap.tickets[0]), TICKET_FIELDS);
  assert.equal(snap.tickets[0]['Slot Date'], '05-01-2026');
});

test('buildSnapshot refuses to run without an access id', async () => {
  await assert.rejects(() => buildSnapshot({ accessId: '', today: '2026-01-31' }), /access id/);
});

test('buildSnapshot propagates a failed chunk instead of writing a partial year', async () => {
  await assert.rejects(
    () => buildSnapshot({
      accessId: 'id', today: '2026-12-23', mode: 'full', concurrency: 1,
      sleep: async () => {},
    fetchImpl: async (url) => url.includes('2026-07-01') ? { ok: false, status: 400 } : ok([row('SR-1')])
    }),
    /HTTP 400/
  );
});

// ── parity with the manual upload path ────────────────────────────
// convert.js (browser ESM) and tickets.js (functions CJS) cannot import each
// other, so the list is duplicated. These tests fail the moment it drifts.
test('convert.js stores exactly the same fields, in the same order', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'convert.js'), 'utf8');
  const m = src.match(/const TICKET_FIELDS = \[([\s\S]*?)\];/);
  assert.ok(m, 'convert.js should declare TICKET_FIELDS');
  const fields = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
  assert.deepEqual(fields, TICKET_FIELDS);
});

test('convert.js no longer narrows the upload to paid tickets', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'convert.js'), 'utf8');
  const fn = src.match(/export async function convertTickets[\s\S]*?\n}/)[0];
  assert.ok(!/\.filter\(/.test(fn), 'convertTickets must not filter rows out');
  assert.ok(/blobJSON\(out, 0\)/.test(fn), 'the ticket upload should be compact JSON');
});

test('the stored field list holds no phone number and keeps the payment stamp', () => {
  assert.ok(!TICKET_FIELDS.includes('Tenant Mobile'));
  assert.ok(TICKET_FIELDS.includes('Tenant Name'));
  assert.ok(TICKET_FIELDS.includes('Payment Received Date'));
  assert.ok(TICKET_FIELDS.includes('Reached Date'));
});

// ── HTTP 400 means two different things ───────────────────────────
// The endpoint answers 400 both when a window holds no tickets (routine, and
// unavoidable with a 60-day look-ahead) and when it holds too many to
// serialise. Only the second is a failure.
const bad = (error) => ({ ok: false, status: 400, json: async () => ({ success: false, error }) });

test('an empty window is an empty result, not a failure', async () => {
  const rows = await fetchChunk('id', '2027-02-01', '2027-02-21',
    async () => bad("Cannot read properties of undefined (reading 'data')"));
  assert.deepEqual(rows, []);
});

test('a window with too many rows is still a failure, and says so', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-12-31',
      async () => bad("Cannot read properties of undefined (reading 'content-length')")),
    /too many tickets/
  );
});

test('any other 400 still fails, carrying the API message', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-01-31', async () => bad('Invalid access id')),
    /HTTP 400: Invalid access id/
  );
});

test('a 400 with an unreadable body still fails', async () => {
  await assert.rejects(
    () => fetchChunk('id', '2026-01-01', '2026-01-31',
      async () => ({ ok: false, status: 400, json: async () => { throw new Error('not json'); } })),
    /HTTP 400/
  );
});

test('a full build survives empty months at the look-ahead end', async () => {
  // Exactly the shape of a real run: 2026 has data, the 2027 months do not.
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'full',
    fetchImpl: async (url) => url.includes('startDate=2027')
      ? bad("Cannot read properties of undefined (reading 'data')")
      : ok([row('SR-' + url.match(/startDate=(\S+?)&/)[1])])
  });
  assert.equal(snap.chunks, 14);
  assert.equal(snap.tickets.length, 12, 'the 12 months with data should all be kept');
});

test('an empty look-ahead does not trip the parallel fallback', async () => {
  let attempts = 0;
  await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'full', concurrency: 3,
    fetchImpl: async (url) => {
      attempts++;
      return url.includes('startDate=2027')
        ? bad("Cannot read properties of undefined (reading 'data')")
        : ok([row('SR-1')]);
    }
  });
  assert.equal(attempts, 14, 'every chunk fetched once; no sequential retry');
});

// ── time budget ───────────────────────────────────────────────────
// A scheduled function is killed outright at 540s. Measured rebuilds of the
// same data took 93s and 333s, so a run has to be able to give up in time to
// leave the saved snapshot alone.
test('a run past its budget stops instead of pulling on', async () => {
  let calls = 0;
  await assert.rejects(
    () => fetchRange('id', monthChunks('2026-01-01', '2026-06-30'), {
      concurrency: 1,
      deadline: 1000,
      now: () => (calls++ < 2 ? 500 : 2000), // time runs out after two chunks
      fetchImpl: async () => ok([row('SR-1')])
    }),
    (err) => err instanceof BudgetError && /ran out of time/.test(err.message)
  );
});

test('a budget failure is not retried sequentially', async () => {
  let fetches = 0;
  await assert.rejects(
    () => fetchRange('id', monthChunks('2026-01-01', '2026-06-30'), {
      concurrency: 3,
      deadline: 0,
      now: () => 1,
      fetchImpl: async () => { fetches++; return ok([]); }
    }),
    (err) => err instanceof BudgetError
  );
  assert.equal(fetches, 0, 'nothing should be fetched, and nothing retried');
});

test('a run inside its budget is unaffected', async () => {
  const snap = await buildSnapshot({
    accessId: 'id', today: '2026-12-23', mode: 'full',
    deadline: Date.now() + 60000,
    fetchImpl: async () => ok([row('SR-1')])
  });
  assert.equal(snap.tickets.length, 1);
});

test('buildSnapshot surfaces a BudgetError so the caller can downgrade', async () => {
  await assert.rejects(
    () => buildSnapshot({
      accessId: 'id', today: '2026-12-23', mode: 'full',
      deadline: Date.now() - 1,
      fetchImpl: async () => ok([row('SR-1')])
    }),
    (err) => err instanceof BudgetError
  );
});

// ── first run must rebuild ────────────────────────────────────────
// Until this system has written the file, the saved copy is the last manual
// upload (historically Paid = Yes only). Merging a full trailing window into
// that leaves a hybrid: paid-only for older months, complete for recent ones.
test('an incremental run becomes a rebuild when nothing has been written yet', () => {
  assert.deepEqual(resolveMode('incremental', {}).mode, 'full');
  assert.deepEqual(resolveMode('incremental', undefined).mode, 'full');
  assert.deepEqual(resolveMode('incremental', { rows: 0 }).mode, 'full');
  assert.match(resolveMode('incremental', {}).reason, /no snapshot/);
});

test('an incremental run stays incremental once a snapshot exists', () => {
  const r = resolveMode('incremental', { rows: 37052, status: 'done' });
  assert.equal(r.mode, 'incremental');
  assert.equal(r.reason, null);
});

test('a requested rebuild is never downgraded', () => {
  assert.equal(resolveMode('full', {}).mode, 'full');
  assert.equal(resolveMode('full', { rows: 37052 }).mode, 'full');
});

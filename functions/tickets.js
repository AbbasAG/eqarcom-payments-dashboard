// Core of the Service Bookings ticket snapshot, kept free of Firebase imports
// so it can be tested on its own. index.js wires it to Storage and Firestore.
//
// Why a snapshot and not a live call like Unit Inventory: getAllTickets takes
// 48-71s per month of data and fails with HTTP 400 ("Cannot read properties of
// undefined (reading 'content-length')") above roughly 11k rows, so the year
// has to be pulled in monthly chunks over several minutes. That cannot happen
// on a page load. The page reads private/tickets.json; this builds it.
//
// Two modes:
//   full        — every month from COVERAGE_START to today. Reconciles edits to
//                 older tickets and drops ones that no longer exist.
//   incremental — a trailing window merged into the saved copy. Cheap, but the
//                 API filters on SLOT DATE, so a June ticket paid in December
//                 never appears in it. The weekly full rebuild is what keeps
//                 the snapshot from drifting.

const BASE = 'https://integration.eqarcom.ae/api/v1/open-apis';
const COVERAGE_START = '2026-01-01'; // fixed start, agreed with the owner
const INCREMENTAL_DAYS = 45;
// Slot Date is the scheduled appointment, so a booking made today for next week
// sits in the future. Without a look-ahead those tickets are missing from the
// file altogether and SR Lookup answers "not found" for a job that is on the
// books. 60 days covers how far ahead AGP schedules.
const LOOKAHEAD_DAYS = 60;
const CHUNK_TIMEOUT_MS = 180000; // a slow month has taken ~71s; leave headroom
// Lowered from 3 after a live run: three large responses at once made the
// endpoint fail on a month it serves fine on its own (see TOO_MANY below).
const DEFAULT_CONCURRENCY = 2;
// A chunk that fails under load is retried on its own, after the pool has
// drained, with a pause between tries. Three tries over ~20s; past that the
// endpoint is not merely busy and the run should fail with the copy intact.
const CHUNK_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [5000, 15000];

// getAllTickets answers HTTP 400 in two unrelated cases, told apart only by the
// message. Neither is documented; both were found by calling it.
//
//   EMPTY_WINDOW — there are no tickets in the window at all. Harmless, and
//     routine here: the 60-day look-ahead usually ends in months nothing is
//     booked in yet. Treated as an empty result, not a failure. Confirmed
//     against Feb 2027, Mar 2027 and Jan 2030, which all answer identically.
//   TOO_MANY — the endpoint could not serialise the response. The message
//     points at size, and a wide enough window does fail this way, but it is
//     NOT purely a row count: on 23 Dec 2026 a live run failed on August 2026,
//     3,819 rows, which both earlier dry runs had pulled without trouble at
//     the same concurrency, and which then succeeded on its own moments later.
//     So treat it as "busy, try again alone" first and "too wide" only if a
//     retry on its own also fails.
const EMPTY_WINDOW = /reading 'data'/;
const TOO_MANY = /content-length/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Out of time, not broken: the caller can fall back to a cheaper run. */
class BudgetError extends Error {
  constructor(message) { super(message); this.budget = true; }
}

// ── Field projection ──────────────────────────────────────────────
// The API returns 46 columns. Tenant Mobile is deliberately excluded: the page
// never reads it, and leaving it out means the file holds no phone numbers at
// all. Tenant Name stays because SR Lookup displays it.
//
// Keep this list and convert.js's TICKET_FIELDS identical, or a manual upload
// and a scheduled run would produce different shapes.
const TICKET_FIELDS = [
  // Read by the page, the statement download and SR Lookup
  'Ticket No', 'Property', 'Unit No', 'Unit Code', 'Tenant Name',
  'Category', 'Sub Category', 'Slot Date', 'Slot Time', 'Status', 'Sub Status',
  'Ticket Type', 'Priority', 'Quantity', 'Original Amount (AED)',
  'Final Amount (AED)', 'Vat (%)', 'Discount (%)', 'Business Unit', 'Zone',
  'Service Provider', 'Description', 'Paid',
  // Kept for reporting. 'Paid' is a flag the operation sets early and often
  // without money arriving, so a real paid rate has to come from
  // 'Payment Received Date'; 'Reached Date' is the technician-arrival stamp.
  'Requested Date', 'Reached Date', 'Payment Received Date', 'Completed Date',
  'Closed Date', 'Closing Reason', 'Closed by', 'Rating', 'Low Rating Reason',
  'Technician Name', 'Ticket Duration', 'Unit Type'
];

// Mirrors convert.js
const DATE_FIELDS = new Set([
  'Requested Date', 'Slot Date', 'Reached Date', 'Payment Received Date',
  'Completed Date', 'Closed Date'
]);
const NUMERIC_FIELDS = new Set([
  'Quantity', 'Original Amount (AED)', 'Vat (%)', 'Discount (%)',
  'Final Amount (AED)', 'Rating'
]);

// ── Formatting, byte-identical to convert.js ──────────────────────
// Dates are built in UTC from the date part alone, so the calendar day never
// shifts with the server's timezone.
function toDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return isNaN(v) ? null : v;
  const s = String(v).trim();
  let m;
  if ((m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/))) {
    return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  }
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) {
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  }
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

function fmtDDMMYYYY(v) {
  const d = toDate(v);
  if (!d) return '';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${d.getUTCFullYear()}`;
}

function num(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  return isFinite(n) ? n : null;
}

/** One API row → the stored shape: exactly TICKET_FIELDS, in that order. */
function trimTicket(row) {
  const out = {};
  for (const f of TICKET_FIELDS) {
    const v = row[f];
    if (DATE_FIELDS.has(f)) {
      out[f] = fmtDDMMYYYY(v);
    } else if (NUMERIC_FIELDS.has(f)) {
      const n = num(v);
      out[f] = n === null ? '' : n;
    } else if (v == null || v === '') {
      out[f] = '';
    } else if (v instanceof Date) {
      out[f] = fmtDDMMYYYY(v);
    } else {
      out[f] = String(v).trim();
    }
  }
  return out;
}

// ── Date windows ──────────────────────────────────────────────────
const iso = (d) => d.toISOString().slice(0, 10);

/**
 * Month-boundary windows covering [from, to] inclusive, e.g.
 * 2026-01-01..2026-01-31, 2026-02-01..2026-02-29, … The last window ends at
 * `to` rather than the month end, so a partial current month is not padded
 * with future dates beyond what was asked for.
 */
function monthChunks(from, to) {
  const start = toDate(from);
  const end = toDate(to);
  if (!start || !end) throw new Error('monthChunks needs two valid dates');
  if (start > end) return [];

  const chunks = [];
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  let cursor = new Date(start);

  while (cursor <= end) {
    // Day 0 of the next month is the last day of this one, leap years included.
    const monthEnd = new Date(Date.UTC(y, m + 1, 0));
    const chunkEnd = monthEnd < end ? monthEnd : end;
    chunks.push({ start: iso(cursor), end: iso(chunkEnd) });
    m += 1;
    if (m > 11) { m = 0; y += 1; }
    cursor = new Date(Date.UTC(y, m, 1));
  }
  return chunks;
}

/** `today` shifted by `days` (negative looks back). */
function shiftDays(today, days) {
  const d = toDate(today);
  if (!d) throw new Error('shiftDays needs a valid date');
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

/** How far ahead a pull reaches, so appointments already booked are included. */
function horizon(today, days = LOOKAHEAD_DAYS) {
  return iso(shiftDays(today, days));
}

/** The trailing window for an incremental run, clamped to COVERAGE_START. */
function incrementalWindow(today, days = INCREMENTAL_DAYS, lookahead = LOOKAHEAD_DAYS) {
  const back = shiftDays(today, -days);
  const floor = toDate(COVERAGE_START);
  return { start: iso(back < floor ? floor : back), end: horizon(today, lookahead) };
}

// ── Fetching ──────────────────────────────────────────────────────
/** One getAllTickets call. Throws HttpError; never returns a partial result. */
async function fetchChunk(accessId, start, end, fetchImpl = fetch) {
  const url = `${BASE}/getAllTickets?ticketStatus=all`
            + `&startDate=${encodeURIComponent(start)}&endDate=${encodeURIComponent(end)}`;
  let resp;
  try {
    resp = await fetchImpl(url, {
      headers: { accessid: accessId },
      signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS)
    });
  } catch (err) {
    throw new HttpError(504, `EQARCOM getAllTickets ${start}..${end} did not respond: ${err.message}`);
  }
  // A 400 is not always a failure. The endpoint answers 400 in two different
  // situations and only one of them is a problem, so the body has to be read
  // before deciding — see EMPTY_WINDOW / TOO_MANY below.
  let json = null;
  try { json = await resp.json(); } catch (err) { json = null; }
  const apiError = String((json && (json.error || json.message)) || '');

  if (!resp.ok) {
    if (EMPTY_WINDOW.test(apiError)) return [];
    if (TOO_MANY.test(apiError)) {
      throw new HttpError(502,
        `EQARCOM getAllTickets ${start}..${end} holds too many tickets for one call; `
        + 'split the window further');
    }
    throw new HttpError(502,
      `EQARCOM getAllTickets ${start}..${end} returned HTTP ${resp.status}`
      + (apiError ? `: ${apiError}` : ''));
  }
  if (!json || json.success !== true || !Array.isArray(json.result)) {
    throw new HttpError(502, `EQARCOM getAllTickets ${start}..${end} returned an unexpected response`);
  }
  return json.result;
}

/** Runs the queue with at most `concurrency` calls in flight. */
async function runPool(chunks, worker, concurrency) {
  const out = new Array(chunks.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= chunks.length) return;
      out[i] = await worker(chunks[i]);
    }
  });
  await Promise.all(lanes);
  return out;
}

/**
 * Every chunk, concurrently where the API allows it. Concurrency has not been
 * proven against this endpoint, so a 400/429/5xx on a parallel run is retried
 * once sequentially before giving up: slower, but it completes.
 */
async function fetchRange(accessId, chunks, opts = {}) {
  const {
    concurrency = DEFAULT_CONCURRENCY, fetchImpl = fetch, log = () => {},
    deadline = Infinity, now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  } = opts;
  // The endpoint's speed varies a lot — a 14-chunk rebuild has taken 93s and
  // has also run past five minutes. A scheduled function is killed at 540s
  // with no chance to tidy up, so stop between chunks while there is still
  // time to fail cleanly and leave the saved copy alone.
  const call = (c) => {
    if (now() > deadline) throw new BudgetError(`ran out of time before ${c.start}..${c.end}`);
    return fetchChunk(accessId, c.start, c.end, fetchImpl);
  };

  // Retry one chunk on its own. The first run of this in production failed on
  // a single month and re-pulled all fourteen to recover; only the chunk that
  // failed needs pulling again, and it needs pulling when nothing else is in
  // flight, which is the condition a sequential redo was really providing.
  const retryChunk = async (c, firstErr) => {
    let err = firstErr;
    for (let attempt = 2; attempt <= CHUNK_ATTEMPTS; attempt++) {
      const pause = RETRY_BACKOFF_MS[attempt - 2] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1];
      if (now() + pause > deadline) {
        throw new BudgetError(`ran out of time before retrying ${c.start}..${c.end}`);
      }
      await sleep(pause);
      try {
        const rows = await call(c);
        log(`${c.start}..${c.end} succeeded on attempt ${attempt}`);
        return rows;
      } catch (e) {
        if (e instanceof BudgetError) throw e;
        err = e;
      }
    }
    throw err;
  };

  if (concurrency > 1 && chunks.length > 1) {
    // Collect failures rather than throwing on the first, so one bad chunk
    // does not discard the good ones alongside it.
    const settled = await runPool(chunks, async (c) => {
      try { return { chunk: c, rows: await call(c) }; } catch (err) {
        if (err instanceof BudgetError) throw err; // no time left to retry
        return { chunk: c, err };
      }
    }, concurrency);

    const failed = settled.filter((r) => r.err);
    if (!failed.length) return settled.flatMap((r) => r.rows);

    log(`${failed.length} of ${chunks.length} chunk(s) failed under concurrency `
      + `(${failed[0].err.message}); retrying those alone`);
    for (const r of failed) {
      r.rows = await retryChunk(r.chunk, r.err);
      delete r.err;
    }
    return settled.flatMap((r) => r.rows);
  }

  const rows = [];
  for (const c of chunks) {
    try {
      rows.push(...await call(c));
    } catch (err) {
      if (err instanceof BudgetError) throw err;
      rows.push(...await retryChunk(c, err));
    }
  }
  return rows;
}

// ── Merging ───────────────────────────────────────────────────────
const ticketNo = (r) => String(r && r['Ticket No'] != null ? r['Ticket No'] : '').trim();

/**
 * De-duplicate on Ticket No, fresh copy wins — the rule the manual process has
 * always used. Rows with a blank Ticket No are dropped: they cannot be keyed,
 * and keeping them would duplicate on every merge.
 */
function mergeTickets(existing, fresh) {
  const byNo = new Map();
  let skipped = 0;
  for (const r of existing || []) {
    const k = ticketNo(r);
    if (k) byNo.set(k, r); else skipped++;
  }
  for (const r of fresh || []) {
    const k = ticketNo(r);
    if (k) byNo.set(k, r); else skipped++;
  }
  return { tickets: [...byNo.values()], skipped };
}

/** Oldest Slot Date first, so the file reads in the same order as the extract. */
function sortBySlotDate(tickets) {
  return tickets.slice().sort((a, b) => {
    const da = toDate(a['Slot Date']);
    const db = toDate(b['Slot Date']);
    return (da ? da.getTime() : 0) - (db ? db.getTime() : 0);
  });
}

/**
 * Which mode a run should actually use.
 *
 * An incremental run merges into whatever is already saved, which is only safe
 * once this system has written that file at least once. Before then the saved
 * copy is the last manual upload — historically Paid = Yes only — and merging
 * a full trailing window into it leaves a hybrid: paid-only for the older
 * months, complete for the recent ones. That reconciles nothing and quietly
 * ruins any paid-against-total figure, so the first run always rebuilds.
 *
 * `last` is the stored status doc (or {} when there has never been a run).
 */
function resolveMode(requested, last) {
  if (requested !== 'incremental') return { mode: requested, reason: null };
  const rows = last && Number(last.rows);
  if (!rows || rows <= 0) {
    return { mode: 'full', reason: 'no snapshot has been written by this system yet' };
  }
  return { mode: 'incremental', reason: null };
}

/**
 * Build a snapshot payload.
 *
 * deps: { accessId, fetchImpl, log, today, existing (array|null), mode }
 * Returns { tickets, mode, coverage, generatedAt, chunks, fetched }.
 */
async function buildSnapshot(deps) {
  const {
    accessId, fetchImpl = fetch, log = () => {},
    today = iso(new Date()), existing = null,
    mode = 'full', concurrency = DEFAULT_CONCURRENCY,
    deadline = Infinity, now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  } = deps;
  if (!accessId) throw new HttpError(500, 'No EQARCOM access id configured for tickets');

  const window = mode === 'incremental'
    ? incrementalWindow(today)
    : { start: COVERAGE_START, end: horizon(today) };
  const chunks = monthChunks(window.start, window.end);
  log(`${mode} pull: ${window.start}..${window.end} in ${chunks.length} chunk(s)`);

  const rows = await fetchRange(accessId, chunks, { concurrency, fetchImpl, log, deadline, now, sleep });
  const fresh = rows.map(trimTicket);

  // An incremental run only ever adds to what is saved; a full rebuild
  // replaces it, which is how tickets that no longer exist leave the file.
  const base = mode === 'incremental' ? existing : null;
  const { tickets, skipped } = mergeTickets(base, fresh);
  if (skipped) log(`${skipped} row(s) had no Ticket No and were skipped`);

  return {
    tickets: sortBySlotDate(tickets),
    mode,
    coverage: mode === 'incremental'
      ? { start: COVERAGE_START, end: window.end, refreshed: window }
      : { start: window.start, end: window.end },
    generatedAt: new Date().toISOString(),
    chunks: chunks.length,
    fetched: fresh.length
  };
}

module.exports = {
  buildSnapshot, resolveMode, monthChunks, incrementalWindow, horizon, shiftDays,
  fetchChunk, fetchRange, mergeTickets, trimTicket, sortBySlotDate,
  toDate, fmtDDMMYYYY, num, HttpError, BudgetError,
  TICKET_FIELDS, COVERAGE_START, INCREMENTAL_DAYS, LOOKAHEAD_DAYS,
  DEFAULT_CONCURRENCY, CHUNK_ATTEMPTS, RETRY_BACKOFF_MS
};

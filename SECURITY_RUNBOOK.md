# EQARCOM Dashboard — Security Runbook

Operational procedures for the EQARCOM Usage Dashboards platform, aligned with
ADSIC (Abu Dhabi Information Security Standards) and UAE PDPL
(Federal Decree-Law 45/2021).

---

## 1. Data architecture

Sensitive extracts NEVER live in the website repository or on GitHub Pages.
They live exclusively in **Firebase Cloud Storage** under the `/private/`
prefix, and are served to the browser only after Firebase Authentication
plus a permission check evaluated by Storage Security Rules.

| Extract             | Storage path               | Accessible to                                        |
|---------------------|----------------------------|------------------------------------------------------|
| Payments / bookings | `private/data.json`        | Users with `payments` OR `serviceBookings` (or admin)|
| Maintenance tickets | `private/tickets.json`     | Users with `serviceBookings` (or admin)              |
| Units / leases      | `private/eqarat_data.js`   | Users with `managementDashboard` (or admin)          |

Rules: see [`storage.rules`](storage.rules) and [`firestore.rules`](firestore.rules).

---

## 2. Uploading a fresh extract (standard workflow)

1. Sign in at <https://eqdashboards.com/> as an admin account.
2. Navigate to **User Management** (admin icon in the header).
3. Under **Upload Data Extracts**, click **Choose & Upload** next to the
   file you want to replace.
4. Pick the local `.json` (or `.js` for `eqarat_data`). The page will:
   - validate file size (≤ 50 MB) and JSON structure client-side
   - upload via the Firebase Storage SDK over HTTPS
   - show the new "Last updated" timestamp on success
5. Refresh any open dashboard tabs; they will pick up the new data on next load.

That is the entire workflow. **Do not** place the files in the repo, do not
commit them, do not paste them into chat / tickets / email.

---

## 3. First-time Firebase configuration (one-time, already done ⇒ skip)

```bash
# From the repo root
firebase login
firebase use eqarcom-dashboard

# Deploy Storage + Firestore rules
firebase deploy --only storage,firestore:rules
```

Enable Cloud Storage for the project via
<https://console.firebase.google.com/project/eqarcom-dashboard/storage> if
it is not already enabled. The default bucket
(`eqarcom-dashboard.firebasestorage.app`) is what the app points to.

### API key restriction (recommended, not yet applied)

In Google Cloud Console → APIs & Services → Credentials, edit the Browser
API key used by the Firebase web app and set **Application restrictions =
HTTP referrers**, allowing only `https://eqdashboards.com/*`.

---

## 4. Breach containment checklist (one-time remediation after VAPT)

The files `data.json`, `tickets.json`, and `eqarat_data.js` were previously
served publicly and committed to a **public** GitHub repository
(`AbbasAG/eqarcom-payments-dashboard`). The data must be treated as
already compromised. Do the following, in order:

1. **Make the GitHub repo private** immediately.
   <https://github.com/AbbasAG/eqarcom-payments-dashboard/settings>
2. **Remove the files from git history** using `git filter-repo`:
   ```bash
   # Install first if needed: brew install git-filter-repo
   git filter-repo --invert-paths \
     --path data.json \
     --path tickets.json \
     --path eqarat_data.js
   git push --force-with-lease origin main
   ```
3. **Ask GitHub to purge cached blobs.** Filter-repo rewrites history, but
   GitHub's content-addressable store keeps unreachable blobs around until
   they are GC'd. Open a request at
   <https://support.github.com/contact/privacy> referencing the specific
   commit SHAs that contained the files.
4. **Confirm the live site no longer serves the old paths.** Expect 404:
   ```bash
   curl -I https://eqdashboards.com/data.json      # → 404
   curl -I https://eqdashboards.com/tickets.json   # → 404
   curl -I https://eqdashboards.com/eqarat_data.js # → 404
   ```
5. **Revoke any existing Firebase sessions** so that the new rules take
   effect immediately:
   ```bash
   # Forces all users to re-authenticate
   firebase auth:export users.json
   # Then, in the console, disable + re-enable or reset passwords for
   # accounts you want to force off.
   ```
6. **Breach notification.** Under UAE PDPL Art. 9, a personal-data breach
   that is likely to harm data subjects must be notified to the UAE Data
   Office and affected individuals. Engage legal counsel; the public
   exposure of tenant names, emails, mobile numbers, unit addresses, and
   financial records will likely cross the notification threshold.
7. **Credential reset guidance to tenants.** Recommend tenants monitor for
   phishing and SMS scams using the leaked data.

---

## 5. Hardening backlog (tracked separately)

These are not blocking Item 1 but should be scheduled:

- [ ] Deploy `storage.rules` and the updated `firestore.rules`
      (`firebase deploy --only storage,firestore:rules`).
- [ ] Enforce the API-key HTTP-referrer restriction.
- [ ] Move off GitHub Pages to Firebase Hosting (gives you control over
      security headers: CSP, HSTS, XCTO, Referrer-Policy, Permissions-Policy).
- [ ] Raise password minimum to 12 characters; enable Firebase MFA for
      admins (requires Identity Platform upgrade).
- [ ] Publish `/.well-known/security.txt` with a vulnerability-disclosure
      contact.
- [ ] Turn on Firebase App Check (reCAPTCHA Enterprise) to block
      non-browser clients from hitting Firestore / Storage with the public
      API key.
- [ ] Re-run the VAPT after changes.

---

## 6. Emergency contacts

- **Product owner / admin:** `abbas.hayat@al-ghurair.com`
- **Security issue disclosure:** create `/.well-known/security.txt`
  before publishing externally.
- **Firebase console:** <https://console.firebase.google.com/project/eqarcom-dashboard>

---

## Unit Inventory (owner-facing, `/inventory`)

Modern, co-branded (Eqarat + EQARCOM) unit inventory for external property
owners. Same Firebase accounts as the internal dashboards.

| Piece | Where |
|---|---|
| Page (sign-in, first-time setup, password reset, inventory) | `inventory/index.html` |
| Live data | Cloud Function `inventoryUnits` (`functions/`), calls EQARCOM `getAllUnits` server-side and returns only the requested property's units |
| EQARCOM access ids | Secret `EQARCOM_ACCESS_IDS` (JSON, e.g. `{"eqarat":"…"}`), keyed by the property's `apiOrg`. Never in the browser or the repo |
| Property registry | Firestore `inventory_properties/{id}` (`name`, `sourceName`, `location`, `apiOrg`) |
| Saved copy (fallback) | Storage `private/inventory/{id}/units.json`, one file per property, shown only when the live call fails. Written by `inventoryUnits` after each fresh EQARCOM load and by `inventorySnapshots` daily at 05:00 Dubai (`functions/snapshot.js`). Failed or empty responses, and a drop to under half the saved units, never replace it (logged as `snapshot kept`); if such a drop is genuine, upload a new file from User Management |
| Access | `users/{email}.unitInventory == true` **and** the property id in `inventoryProperties` (admins see all). Off unless set — no legacy default-on |

External owners: add them with **External owner — Unit Inventory only** ticked
(sets `external: true` and every internal dashboard explicitly off), then
Edit → tick their property. They set their password at
`eqdashboards.com/inventory` → *Set up your account* and must **verify their
email** before anything loads.

### Isolation guarantees (an owner must never see another property)

Every check is enforced server-side; the page only mirrors them.

| What an owner might try | What stops it |
|---|---|
| Call `inventoryUnits` with another property id | Function checks the id against `inventoryProperties` *before* looking the property up (same 403 whether or not it exists) |
| Read the response and find other properties' units | Filter happens on the server by the admin-set `sourceName`; only that property's rows are returned |
| See the EQARCOM access id | Lives only in the `EQARCOM_ACCESS_IDS` secret on the server |
| Read another property's backup file in Storage | `storage.rules` → `hasInventoryProperty(propId)` |
| Add a property to their own record | Users can only change `registered`, `uid`, `lastVisited` on their own doc |
| Read other users' records (and their properties) | `users/{email}` readable only by its owner (and admin); no pre-login lookup |
| List all properties / all client organisations | `inventory_properties`: `get` only for assigned ids, `list` admin only; `management_orgs`: internal Management Overview users and admins only |
| Reach the internal extracts (payments, tickets, overview) | `external == true` blocks them in `storage.rules`, whatever the other flags say |
| Set the password for an invited owner's email before they do | Owners need a **verified** email for their own record, the registry entry, the function and the backup file; the squatter can't verify an inbox they don't control. The real owner recovers with *Forgot password*, which also ends the squatter's sessions (function checks revoked tokens) |

Residual risk: if someone pre-registers an invited address and the real owner
then clicks the resulting verification email without ever trying to sign in,
that login becomes verified. Keep the window short (invite and tell the owner
the same day), and check **Registered** in User Management matches when the
owner says they set up.

Rules and saved-copy tests (local emulator, demo project, no real data):

```bash
cd security-tests && npm install && npm test
```

One-time setup (requires the Firebase project on the Blaze plan):

```bash
npm install -g firebase-tools
firebase login
firebase use eqarcom-dashboard
firebase functions:secrets:set EQARCOM_ACCESS_IDS     # paste {"eqarat":"<Eqarat LLC production access id>"}
firebase deploy --only functions,firestore:rules,storage
```

The stricter `users` / `management_orgs` rules also change the internal
`register.html` flow (no lookup before sign-in). Deploy the rules and the site
together.

---

## Service Bookings ticket snapshot (`private/tickets.json`)

The Service Bookings page used to be fed by hand: pull `getAllTickets`, build an
xlsx, convert it in `admin.html`, upload. It is now refreshed on a schedule. The
manual upload still works and is the fallback.

### Why a snapshot and not a live call

`getAllTickets` takes 48–71 seconds per month of data and fails with HTTP 400
(`Cannot read properties of undefined (reading 'content-length')`) on windows it
considers too large, so a year has to be pulled in monthly chunks over several
minutes.
That cannot happen on a page load — unlike Unit Inventory, which pulls live. The
page therefore always reads the saved snapshot.

### What the file holds

A flat JSON array of **every** ticket (not just paid ones) from **1 Jan 2026** to
**60 days ahead of today**, 35 columns per ticket, gzipped. One organisation
only: Al Ghurair Properties, written from a single `accessid`.

The look-ahead matters: the API filters on **Slot Date**, the scheduled
appointment, so a job booked today for next week is dated in the future.
Stopping at today would leave it out of the file entirely and SR Lookup would
answer "not found" for a booking that is on the books.

- **`Tenant Mobile` is deliberately excluded.** Nothing on the page reads it, so
  the file holds no phone numbers at all. `Tenant Name` is kept because SR Lookup
  displays it.
- Also dropped: `Requested By`, `Recurrence`, `Review`, `Closing Comments`,
  `Comments`, and the interim workflow stamps. They are unread and verbose.
- The field list is duplicated in `functions/tickets.js` (`TICKET_FIELDS`) and
  `convert.js` (`TICKET_FIELDS`) because one is CommonJS on the server and the
  other browser ESM. `functions/tickets.test.js` fails if the two drift, which
  matters: a manual upload and a scheduled run write the same file.

### How it is refreshed

| | |
|---|---|
| `ticketsSnapshot` | Scheduled, 05:30 `Asia/Dubai`, 540 s, 512 MiB. Mon–Sat pulls the last 45 days plus the 60-day look-ahead and merges it in; **Sunday rebuilds the whole span**. |
| `ticketsRefresh` | `onRequest`, 1800 s, **admins only**. The same full rebuild, behind the page's Refresh button. |
| `system/tickets_snapshot` | Run status: `status`, `mode`, `startedAt`, `finishedAt`, `rows`, `bytes`, `coverage`, `error`. Admin-read, nobody-write. |

The Sunday rebuild is not optional. The API filters on **Slot Date**, so a ticket
whose slot was in June but which was paid or closed in December never appears in
a trailing window, and tickets that no longer exist are only dropped by a full
rebuild. Incremental alone would drift.

**Timing, and why there is a budget.** The endpoint's speed varies a lot: two
full rebuilds of the same data, hours apart, took **93 s** and **333 s** (14
monthly chunks). The first production run took **180 s** including a retry. A scheduled function is killed outright at
540 s with no chance to tidy up, so the run stops pulling at **400 s** and
raises a `BudgetError`. On a Sunday that means the rebuild is abandoned and a
cheap incremental run happens instead, so the day still refreshes and the saved
snapshot is never left half-written; the next Sunday tries again. An admin can
force a rebuild at any time from the page, which has a 30-minute budget.

If Sunday rebuilds start failing on budget week after week, that is the signal
to move the rebuild to its own Cloud Scheduler job pointed at `ticketsRefresh`
(an HTTPS function, so up to 3600 s) rather than raising the scheduled ceiling,
which cannot go above 540 s.

**The refresh request is held open on purpose.** Cloud Run only guarantees CPU
while a request is being handled, so answering first and working afterwards can
get a run throttled half-way. The page does not await the call — it polls the
status doc instead.

### `getAllTickets` quirks worth knowing

Neither is documented; both were found by calling it.

- **HTTP 400 means two different things**, told apart only by the message:
  - `…(reading 'data')` — the window holds **no tickets at all**. Harmless and
    routine here, because the 60-day look-ahead usually ends in months nothing
    is booked in yet. `fetchChunk` returns an empty list for it. Verified
    identical against Feb 2027, Mar 2027 and Jan 2030.
  - `…(reading 'content-length')` — the endpoint **could not serialise the
    response**. The message points at size, and a wide enough window does fail
    this way, which is why the pull is chunked by month at all. But it is **not
    purely a row count**: the first production run, 23 Dec 2026, failed on
    August 2026 — *3,819 rows*, a month both earlier dry runs had pulled without
    trouble at the same concurrency, and which succeeded on its own moments
    later. Read it as "busy, try again alone" first and "too wide" only if a
    retry on its own fails too. An earlier version of this runbook called it a
    hard ceiling around 11k rows; that was wrong.

  Treating every 400 as a failure is the obvious mistake, and it breaks the job
  every single day once a look-ahead is in play.
- **The date filter is on `Slot Date`**, the scheduled appointment — not
  Requested Date. Proven empirically: on a 10,802-row pull, Slot Date was 100%
  inside the window while every other date column had rows outside it.
- Data exists **before 1 Jan 2026** (Jan 2025 alone returns 3,642 tickets). The
  coverage start is a deliberate choice, not a limit of the API.

### The first run always rebuilds

An incremental run merges into whatever is saved, which is only safe once this
system has written that file at least once. Before then the saved copy is the
last **manual** upload — historically `Paid = Yes` only — and merging a full
trailing window into it leaves a hybrid: paid-only for the older months,
complete for the recent ones. It reconciles nothing and quietly ruins any
paid-against-total figure.

`resolveMode()` therefore upgrades any incremental run to a rebuild while
`system/tickets_snapshot` records no successful run (`rows` unset or zero). It
is self-healing: delete the status doc and the next run rebuilds from scratch.

### Guards

- Nothing is written if the pull is empty, or if the new row count is below half
  the saved count (`tooFewToReplace`, shared with the units snapshot). A bad API
  day leaves the good copy in place and the run is recorded as failed.
- A chunk that fails every attempt aborts the whole run; a partial year is
  never written.
- **Concurrency is 2, and only the failed chunk is pulled again.** Both numbers
  come from the first production run. It went out at concurrency 3, August
  failed, and the code then re-pulled all fourteen chunks sequentially to
  recover: correct, but it discarded thirteen good chunks to fix one. Now the
  pool collects failures instead of throwing on the first, and each failed
  chunk is retried **on its own, after the pool has drained** — which is the
  condition a sequential redo was really providing — up to `CHUNK_ATTEMPTS`
  (3) tries with a 5 s then 15 s pause. A retry is skipped if the remaining
  budget will not cover the pause, so a near-deadline run fails cleanly rather
  than being killed mid-write.
- Concurrency 3 is not inherently broken; it ran twice without incident. 2 is
  simply the setting that stopped provoking the failure, at a cost of roughly a
  third more wall clock on a rebuild.
- A run whose instance was killed leaves `status: running`; anything older than
  the refresh timeout is treated as dead so it cannot block later refreshes.

### Access

Unchanged from the manual era: `storage.rules` gates `private/tickets.json` on
`hasBookings()`, so internal users with Service Bookings (and admins) can read
it, and external owners never can. The functions write through the admin SDK,
which bypasses rules; no client may write the status doc.

**The access id never enters the repo.** It lives in the `EQARCOM_ACCESS_IDS`
secret as JSON keyed by organisation:

```bash
firebase functions:secrets:set EQARCOM_ACCESS_IDS
# {"eqarat":"<existing id>","alghurair":"<AGP id>"}
firebase deploy --only functions
```

A bare value (no JSON) is still read as the `eqarat` id, so the existing secret
keeps working until AGP is added — but `ticketsSnapshot` fails with
`No EQARCOM access id for "alghurair"` until it is.

### Known limits

- **It grows.** ~37k tickets a year. End of 2027 is ~74k rows (~5.6 MB gzipped,
  ~65 MB parsed in the browser) and the Sunday rebuild will outgrow the 540 s
  ceiling. When it does: move the rebuild onto `ticketsRefresh`'s longer budget
  with its own Cloud Scheduler job, and split the file per year.
- A **manual** upload is uncompressed (~32 MB for 2026) against the 50 MB cap in
  `storage.rules`; it will cross that during 2028.

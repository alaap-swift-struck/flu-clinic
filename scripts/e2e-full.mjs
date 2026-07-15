/**
 * The exhaustive FC2Y behaviour suite — every endpoint, every rule, every
 * scenario — run against the LIVE worker and the REAL Glide table.
 *
 * The vitest suite mocks Glide to prove the LOGIC. This proves the INTEGRATION,
 * and captures the real request and real response for every case so the behaviour
 * can be read off rather than taken on trust.
 *
 *   node scripts/e2e-full.mjs --key <api_key>
 *
 * Redemptions are permanent, so each run consumes a handful of vouchers. The row
 * picker walks each family and selects only rows still in the right state, which
 * makes the suite safely re-runnable until the imported rows are exhausted.
 *
 * Writes test-data/e2e-results.json — the captured evidence.
 */

import { writeFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, token, i, all) => {
    if (token.startsWith("--")) pairs.push([token.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);

const BASE = args.url ?? "https://flu-clinic.swift-struck.workers.dev";
const KEY = args.key;
if (!KEY) {
  console.error("usage: node scripts/e2e-full.mjs --key <api_key>");
  process.exit(1);
}

// Which suite of test rows to run against. Must match the --prefix used to
// generate + import them (default fc-e2e; e.g. fc-qa for a teammate's set).
const PREFIX = (args.prefix ?? "fc-e2e").replace(/[^a-z0-9-]/g, "").toLowerCase();

const ODS_A = "TESTODSA"; // the ODS the pre-reserved Glide rows are locked to
const ODS_B = "TESTODSB";
const in_days = (n) => new Date(Date.now() + n * 86_400_000).toISOString();

const FAMILY_SIZE = {
  fresh: 20, reservable: 25, concurrency: 10, redeemed: 8, unactivated: 8,
  expired: 8, future: 8, "reserved-ods": 12, "reserved-noods": 12,
};

const results = [];
let group = "";

async function raw(path, { method = "POST", body, auth = KEY, headers } = {}) {
  const h = headers ?? {
    ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
    "Content-Type": "application/json",
  };
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

async function step({ name, rule, why, path, body, method, auth, headers, expect }) {
  const res = await raw(path, { method, body, auth, headers });
  const code = res.body?.details ?? res.body?.error ?? res.body?.message;
  const ok = res.status === expect.status && (!expect.code || code === expect.code);

  results.push({
    group, name, rule, why,
    request: { method: method ?? "POST", path, body: body ?? null },
    response: { status: res.status, body: res.body },
    expected: expect, ok,
  });

  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}\n        -> ${res.status} ${code ?? ""}${ok ? "" : `   (expected ${expect.status} ${expect.code ?? ""})`}`);
  return res;
}

const section = (title) => { group = title; console.log(`\n${title}`); };

async function row(code) {
  const res = await raw("/voucher_exists", { body: { voucher_code: code, pharmacy_code: "PROBE" } });
  return res.body?.data ?? {};
}

function prove(name, rule, why, actual, expected) {
  const ok = Object.entries(expected).every(([k, v]) =>
    typeof v === "function" ? v(actual[k]) : actual[k] === v);
  results.push({
    group, name, rule, why,
    request: { method: "read-back", path: "/voucher_exists (the Glide row)", body: null },
    response: { status: ok ? 200 : 500, body: actual },
    expected: { glide_columns: expected }, ok,
  });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
}

const wipe = (code) => raw("/dev_wipe", { body: { voucher_code: code, pharmacy_code: "E2E-RESET" } });

const truthy = (v) => v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");

/** Reads a voucher's real state out of Glide. */
async function inspect(code) {
  const res = await raw("/voucher_exists", { body: { voucher_code: code, pharmacy_code: "PROBE" } });
  if (res.status !== 200) return null;
  const d = res.body.data;
  return {
    code,
    activated: truthy(d.PRjtB),
    redeemed: truthy(d.YsmfI),
    reserved: truthy(d.EbhPG),
    reservation_id: d["8ewhF"] || null,
    ods: d.N0NHK || null,
  };
}

/** Walks a family and returns the first `n` rows still in the state we need. */
async function pick(family, n, predicate) {
  const found = [];
  for (let i = 1; i <= FAMILY_SIZE[family] && found.length < n; i++) {
    const code = `${PREFIX}-${family}-${String(i).padStart(3, "0")}`;
    const state = await inspect(code);
    if (state && predicate(state)) found.push(state);
  }
  if (found.length < n) {
    console.error(`\nOut of usable "${family}" rows (needed ${n}, found ${found.length}).`);
    console.error(`Re-import test-data/fc2y-test-rows.csv to top them up.\n`);
    process.exit(1);
  }
  return found;
}

console.log(`\nFC2Y exhaustive behaviour suite  ->  ${BASE}\n`);
console.log("Selecting unused test rows...");

const free = (s) => s.activated && !s.redeemed && !s.reserved;
const [RO, SAN, WALKIN, DSPEND] = (await pick("fresh", 4, free)).map((s) => s.code);
const [LIFE, NEVER_RESERVED] = (await pick("reservable", 2, free)).map((s) => s.code);
const [STORM] = (await pick("concurrency", 1, free)).map((s) => s.code);
const ODS_ROWS = await pick("reserved-ods", 3, (s) => s.reserved && !s.redeemed && s.ods);
const NOODS_ROWS = await pick("reserved-noods", 2, (s) => s.reserved && !s.redeemed && !s.ods);
const [REDEEMED] = (await pick("redeemed", 1, (s) => s.redeemed)).map((s) => s.code);
const [UNACTIVATED] = (await pick("unactivated", 1, (s) => !s.activated)).map((s) => s.code);
const [EXPIRED] = (await pick("expired", 1, (s) => s.activated && !s.redeemed)).map((s) => s.code);
const [FUTURE] = (await pick("future", 1, (s) => s.activated && !s.redeemed)).map((s) => s.code);

const [LOCK_BLOCK, LOCK_REDEEM, LOCK_HELD] = ODS_ROWS;
const [NOODS_BLOCK, NOODS_RELEASE] = NOODS_ROWS;

console.log(`  read-only=${RO}  walk-in=${WALKIN}  lifecycle=${LIFE}  storm=${STORM}`);
console.log(`  ods-lock=${LOCK_BLOCK.code}/${LOCK_REDEEM.code}  no-ods=${NOODS_BLOCK.code}/${NOODS_RELEASE.code}`);

for (const c of [RO, SAN, WALKIN, DSPEND, LIFE, NEVER_RESERVED, STORM, REDEEMED, UNACTIVATED, EXPIRED, FUTURE,
  LOCK_BLOCK.code, LOCK_REDEEM.code, LOCK_HELD.code, NOODS_BLOCK.code, NOODS_RELEASE.code]) await wipe(c);

// =====================================================================
section("1. Router & security — rejected at the edge, before any database work");

await step({ name: "A GET request is refused", rule: "POST only",
  why: "The API mutates state. Allowing GET would let a voucher be spent by a link preview or a crawler.",
  path: "/redeem", method: "GET", headers: {}, expect: { status: 405, code: "method_not_allowed" } });

await step({ name: "No Authorization header", rule: "Every request must carry a Bearer token",
  why: "Without this, anyone who guessed a voucher code could redeem it.",
  path: "/redeem", headers: { "Content-Type": "application/json" }, body: { voucher_code: RO, pharmacy_code: ODS_A },
  expect: { status: 401, code: "missing_or_malformed_bearer_auth_header" } });

await step({ name: "An unknown API key", rule: "The key must exist in the KV guest list",
  why: "Keys are issued per provider group and can be revoked instantly by deleting them from KV.",
  path: "/redeem", auth: "definitely_not_a_real_key", body: { voucher_code: RO, pharmacy_code: ODS_A },
  expect: { status: 401, code: "unauthorized_api_access_credential_token" } });

await step({ name: "An unknown endpoint path", rule: "Only the nine known paths are routed",
  why: "A typo in an integrator's URL fails loudly instead of silently doing nothing.",
  path: "/redeemer", body: { voucher_code: RO, pharmacy_code: ODS_A },
  expect: { status: 404, code: "requested_api_endpoint_resource_not_found" } });

await step({ name: "/redeem without a pharmacy_code", rule: "The six original endpoints require voucher_code AND pharmacy_code",
  why: "We must always know which branch provided the service. This is the original 422 contract, unchanged.",
  path: "/redeem", body: { voucher_code: RO },
  expect: { status: 422, code: "missing_required_voucher_code_or_pharmacy_code_parameters" } });

await step({ name: "/validate without a code", rule: "/validate requires only a voucher code",
  why: "A booking portal checking eligibility has no pharmacy to name yet, so the ODS is optional here.",
  path: "/validate", body: {}, expect: { status: 422, code: "missing_required_voucher_code_parameter" } });

await step({ name: "/reserve without an appointmentDate", rule: "/reserve requires code + odsCode + appointmentDate",
  why: "The appointment is what the auto-release deadline is computed from, so a reservation cannot exist without one.",
  path: "/reserve", body: { redemption_code: LIFE, odsCode: ODS_A },
  expect: { status: 422, code: "missing_required_reserve_parameters" } });

await step({ name: "/reserve with an unparseable appointmentDate", rule: "The appointment date must be a real date",
  why: "Garbage in would produce a nonsense reservedUntil and a lock that never expires correctly.",
  path: "/reserve", body: { redemption_code: LIFE, odsCode: ODS_A, appointmentDate: "next tuesday-ish" },
  expect: { status: 422, code: "invalid_appointment_date" } });

await step({ name: "/release without a reservationId", rule: "/release requires code + reservationId",
  why: "The reservationId is what proves the caller owns the booking they are cancelling.",
  path: "/release", body: { code: LIFE }, expect: { status: 422, code: "missing_required_release_parameters" } });

// =====================================================================
section("2. Sanitisation — pharmacists type and paste, so input is messy");

await step({ name: "UPPERCASE code with leading/trailing spaces still resolves",
  rule: "Codes are trimmed and lowercased before the Glide lookup",
  why: "Glide can only match exactly. Both sides are normalised, so casing and whitespace can never cause a false 'not found'.",
  path: "/voucher_exists", body: { voucher_code: `   ${SAN.toUpperCase()}  `, pharmacy_code: " testodsa " },
  expect: { status: 200, code: "voucher_exists" } });

await step({ name: "BeWell's parameter names are accepted as aliases",
  rule: "redemption_code / odsCode are synonyms for voucher_code / pharmacy_code",
  why: "BeWell and the pharmacy integrations speak different vocabularies. Neither side has to change.",
  path: "/validate", body: { redemption_code: SAN.toUpperCase() },
  expect: { status: 200, code: "voucher_is_eligible" } });

// =====================================================================
section("3. Read-only sub-endpoints on a healthy voucher");

await step({ name: "/voucher_exists", rule: "The code must exist in Glide",
  why: "The cheapest possible check, and it returns the raw row for custom client-side logic.",
  path: "/voucher_exists", body: { voucher_code: RO, pharmacy_code: ODS_A }, expect: { status: 200, code: "voucher_exists" } });

await step({ name: "/voucher_activated", rule: "The patient must have claimed the voucher online",
  why: "A voucher that was bought but never claimed is not yet anyone's entitlement.",
  path: "/voucher_activated", body: { voucher_code: RO, pharmacy_code: ODS_A }, expect: { status: 200, code: "voucher_is_activated" } });

await step({ name: "/is_redeemed", rule: "The voucher must be unspent",
  why: "Checks the local edge cache first, so a rapid re-scan is caught in ~2ms without waiting on Glide.",
  path: "/is_redeemed", body: { voucher_code: RO, pharmacy_code: ODS_A }, expect: { status: 200, code: "voucher_is_available_for_use" } });

await step({ name: "/expiry_check", rule: "Now must fall inside the season window",
  why: "Returns the actual season dates so the pharmacy UI can tell the patient when the voucher is valid.",
  path: "/expiry_check", body: { voucher_code: RO, pharmacy_code: ODS_A }, expect: { status: 200, code: "voucher_is_within_valid_season_dates" } });

await step({ name: "/validate — all four checks in one call",
  rule: "Eligibility = exists + activated + unspent + in-season, and reports the reservation state",
  why: "One round trip for a booking portal instead of four, and it never locks anything.",
  path: "/validate", body: { redemption_code: RO }, expect: { status: 200, code: "voucher_is_eligible" } });

// =====================================================================
section("4. Existence rule");
await step({ name: "A code that does not exist", rule: "Unknown codes are rejected with 404",
  why: "Mistyped or invented codes fail cleanly and the pharmacist is told to re-check the code.",
  path: "/redeem", body: { voucher_code: "fc-this-code-is-invented", pharmacy_code: ODS_A },
  expect: { status: 404, code: "voucher_not_found" } });

// =====================================================================
section("5. Activation rule — an unclaimed voucher cannot be used");
for (const [label, path, body] of [
  ["/voucher_activated", "/voucher_activated", { voucher_code: UNACTIVATED, pharmacy_code: ODS_A }],
  ["/redeem", "/redeem", { voucher_code: UNACTIVATED, pharmacy_code: ODS_A }],
  ["/validate", "/validate", { redemption_code: UNACTIVATED }],
  ["/reserve", "/reserve", { redemption_code: UNACTIVATED, odsCode: ODS_A, appointmentDate: in_days(7) }],
]) {
  await step({ name: `unactivated -> ${label}`, rule: "Activation gates redemption AND reservation",
    why: "You cannot book or spend a voucher the patient has not claimed. The same gate guards every door.",
    path, body, expect: { status: 400, code: "voucher_not_activated" } });
}

// =====================================================================
section("6. Redemption rule — a spent voucher is finished, permanently");
for (const [label, path, body] of [
  ["/is_redeemed", "/is_redeemed", { voucher_code: REDEEMED, pharmacy_code: ODS_A }],
  ["/redeem", "/redeem", { voucher_code: REDEEMED, pharmacy_code: ODS_A }],
  ["/validate", "/validate", { redemption_code: REDEEMED }],
  ["/reserve", "/reserve", { redemption_code: REDEEMED, odsCode: ODS_A, appointmentDate: in_days(7) }],
  ["/release", "/release", { code: REDEEMED, reservationId: "anything" }],
]) {
  await step({ name: `already redeemed -> ${label}`,
    rule: "Redeemed is a terminal state — it cannot be re-spent, re-booked or un-done",
    why: "The vaccine has been given. Nothing may reverse or reuse that, including a release.",
    path, body, expect: { status: 409, code: "voucher_already_redeemed" } });
}

// =====================================================================
section("7. Season rules");
await step({ name: "season has closed -> /expiry_check", rule: "Now must be before the season end date",
  why: "The 403 carries the real dates so the patient can be told exactly when the voucher was valid.",
  path: "/expiry_check", body: { voucher_code: EXPIRED, pharmacy_code: ODS_A }, expect: { status: 403, code: "voucher_expired" } });
await step({ name: "season has closed -> /redeem", rule: "An out-of-season voucher cannot be spent",
  why: "Vouchers are funded per season; spending one outside its window breaks reconciliation.",
  path: "/redeem", body: { voucher_code: EXPIRED, pharmacy_code: ODS_A }, expect: { status: 403, code: "voucher_expired" } });
await step({ name: "season has closed -> /reserve", rule: "An out-of-season voucher cannot even be booked",
  why: "Blocking at booking time stops a patient turning up to an appointment that could never be honoured.",
  path: "/reserve", body: { redemption_code: EXPIRED, odsCode: ODS_A, appointmentDate: in_days(7) }, expect: { status: 403, code: "voucher_expired" } });
await step({ name: "season has not opened yet -> /redeem", rule: "Now must be after the season start date",
  why: "The mirror image of expiry — a next-season voucher cannot be spent early.",
  path: "/redeem", body: { voucher_code: FUTURE, pharmacy_code: ODS_A }, expect: { status: 403, code: "voucher_not_yet_valid" } });
await step({ name: "season has not opened yet -> /reserve", rule: "A not-yet-valid voucher cannot be booked",
  why: "Same reason as expiry: never let a booking exist that cannot be fulfilled.",
  path: "/reserve", body: { redemption_code: FUTURE, odsCode: ODS_A, appointmentDate: in_days(7) }, expect: { status: 403, code: "voucher_not_yet_valid" } });

// =====================================================================
section("8. Walk-in redemption — RESERVATION IS NOT REQUIRED");
await step({ name: "An unreserved voucher redeems at any pharmacy",
  rule: "Reservation is an OPTIONAL lock, never a prerequisite",
  why: "The most important guarantee of the whole change: pharmacies that never touch BeWell are completely unaffected.",
  path: "/redeem", body: { voucher_code: `  ${WALKIN.toUpperCase()} `, pharmacy_code: ODS_B },
  expect: { status: 200, code: "voucher_successfully_redeemed" } });

prove("Glide is correctly mutated by a redemption",
  "Redeeming writes Redeemed, the pharmacy code and a UTC timestamp",
  "Proof the write actually lands in Glide — read straight back out of the table.",
  await row(WALKIN), { YsmfI: true, Ng3Pu: ODS_B, rwt65: (v) => typeof v === "string" && v.endsWith("Z") });

// =====================================================================
section("9. Double-spend & concurrency");
await step({ name: "First scan wins", rule: "A valid voucher redeems once", why: "The happy path.",
  path: "/redeem", body: { voucher_code: DSPEND, pharmacy_code: ODS_A }, expect: { status: 200, code: "voucher_successfully_redeemed" } });
await step({ name: "The second scan is blocked", rule: "A voucher can never be spent twice",
  why: "Caught by the edge cache in ~2ms, without even waiting for Glide to finish syncing.",
  path: "/redeem", body: { voucher_code: DSPEND, pharmacy_code: ODS_A }, expect: { status: 409, code: "voucher_already_redeemed" } });

const storm = await Promise.all(Array.from({ length: 20 }, () =>
  raw("/redeem", { body: { voucher_code: STORM, pharmacy_code: ODS_A } })));
const wins = storm.filter((r) => r.status === 200).length;
const conflicts = storm.filter((r) => r.status === 409).length;
const storm_ok = wins === 1 && conflicts === 19;
results.push({
  group, name: "20 simultaneous scans of ONE code",
  rule: "Exactly one redemption succeeds; every other request loses",
  why: "The Durable Object forces same-code requests into a single-file queue, so two pharmacies scanning the same code in the same millisecond cannot both win. This is the race condition the whole architecture exists to kill.",
  request: { method: "POST x20 (parallel)", path: "/redeem", body: { voucher_code: STORM, pharmacy_code: ODS_A } },
  response: { status: 200, body: { successes: wins, conflicts, race_conditions: 20 - wins - conflicts } },
  expected: { successes: 1, conflicts: 19 }, ok: storm_ok,
});
console.log(`  ${storm_ok ? "PASS" : "FAIL"}  20 simultaneous scans -> ${wins} win, ${conflicts} conflicts`);

// =====================================================================
section("10. Reserve — booking a voucher for one pharmacy");

const reserved = await step({ name: "Reserve a free voucher",
  rule: "Activated -> Reserved, locked to the reserving ODS",
  why: "Returns a reservationId (BeWell stores it to reschedule or cancel) and a reservedUntil deadline.",
  path: "/reserve", body: { redemption_code: LIFE, odsCode: ODS_A, service: "Flu vaccination",
    appointmentDate: "2026-09-10T10:00:00.000Z", appointmentUuid: "e2e-appt-lifecycle" },
  expect: { status: 200, code: "voucher_successfully_reserved" } });
const RES_ID = reserved.body?.data?.reservationId;

const until_ok = reserved.body?.data?.reservedUntil === "2026-09-10T12:00:00.000Z";
results.push({
  group, name: "reservedUntil = appointment + the auto-release buffer",
  rule: "The hold lasts 120 minutes past the appointment (AUTO_RELEASE_BUFFER_MINUTES)",
  why: "After that window the Durable Object's alarm auto-releases the voucher, so a no-show never strands it.",
  request: { method: "—", path: "arithmetic on the /reserve response", body: null },
  response: { status: 200, body: { appointmentDate: "2026-09-10T10:00:00.000Z", reservedUntil: reserved.body?.data?.reservedUntil } },
  expected: { reservedUntil: "2026-09-10T12:00:00.000Z" }, ok: until_ok,
});
console.log(`  ${until_ok ? "PASS" : "FAIL"}  reservedUntil = appointment + 120 min`);

prove("Glide is correctly mutated by a reservation",
  "Reserving writes Reserved, the id, the ODS, the deadline, the service and the appointment",
  "Proof the reservation columns actually land in Glide.",
  await row(LIFE), { EbhPG: true, "8ewhF": RES_ID, N0NHK: ODS_A, s08CS: "Flu vaccination", gwS5p: "e2e-appt-lifecycle" });

await step({ name: "/validate now reports the lock", rule: "Validate is read-only but reservation-aware",
  why: "BeWell can see who holds a voucher without touching it.",
  path: "/validate", body: { redemption_code: LIFE }, expect: { status: 200, code: "voucher_is_eligible" } });

await step({ name: "Re-sending the SAME reservationId reschedules in place",
  rule: "A reschedule updates the booking; it never creates a second reservation",
  why: "When a patient moves their appointment, BeWell re-calls /reserve with the existing id. The timestamps move, the id does not.",
  path: "/reserve", body: { redemption_code: LIFE, odsCode: ODS_A, reservationId: RES_ID, appointmentDate: "2026-09-20T14:00:00.000Z" },
  expect: { status: 200, code: "voucher_successfully_reserved" } });

await step({ name: "A DIFFERENT booking cannot reserve it", rule: "One voucher, one live reservation",
  why: "One voucher = one patient = one vaccine = one slot. Two pharmacies cannot both hold it.",
  path: "/reserve", body: { redemption_code: LIFE, odsCode: ODS_B, appointmentDate: in_days(7) },
  expect: { status: 409, code: "voucher_already_reserved" } });

await step({ name: "A voucher already reserved in Glide cannot be re-reserved",
  rule: "The lock is honoured no matter who created it",
  why: "Reservations written directly into Glide are respected exactly like ones made through /reserve.",
  path: "/reserve", body: { redemption_code: LOCK_HELD.code, odsCode: ODS_B, appointmentDate: in_days(7) },
  expect: { status: 409, code: "voucher_already_reserved" } });

// =====================================================================
section("11. The ODS lock on /redeem — the heart of the feature");

await step({ name: "*** A DIFFERENT pharmacy CANNOT redeem a reserved voucher ***",
  rule: "While held, only the reserving ODS may spend it",
  why: "The fraud stopper: a voucher booked at branch A cannot be walked into branch B and spent.",
  path: "/redeem", body: { voucher_code: LIFE, pharmacy_code: ODS_B },
  expect: { status: 403, code: "voucher_reserved_for_another_pharmacy" } });

prove("...and the blocked voucher is still UNSPENT", "A refused redemption must not mutate anything",
  "Proof the 403 is a true block, not a partial write.",
  await row(LIFE), { YsmfI: "", EbhPG: true });

await step({ name: "A Glide-made reservation ALSO enforces its ODS",
  rule: "The lock works on reservations we did not create",
  why: `${LOCK_BLOCK.code} was reserved for ${LOCK_BLOCK.ods} directly in Glide. ${ODS_B} is refused.`,
  path: "/redeem", body: { voucher_code: LOCK_BLOCK.code, pharmacy_code: ODS_B },
  expect: { status: 403, code: "voucher_reserved_for_another_pharmacy" } });

await step({ name: "Reserved but with NO ODS on record -> nobody may spend it (fail closed)",
  rule: "A lock with no identifiable holder is not spendable by anyone",
  why: "Previously this silently disabled the lock and let ANY pharmacy redeem. It now fails closed until released.",
  path: "/redeem", body: { voucher_code: NOODS_BLOCK.code, pharmacy_code: ODS_A },
  expect: { status: 403, code: "voucher_reservation_ods_missing" } });

await step({ name: "The RESERVING pharmacy CAN redeem", rule: "The holder fulfils its own booking",
  why: "The patient attended; the pharmacist marks them present and the voucher is spent.",
  path: "/redeem", body: { voucher_code: LOCK_REDEEM.code, pharmacy_code: LOCK_REDEEM.ods },
  expect: { status: 200, code: "voucher_successfully_redeemed" } });

prove("Redeeming a reserved voucher clears the hold but KEEPS the audit trail",
  "Redeemed=true, Reserved=false, reservation id/ODS retained",
  "The voucher is no longer held (it is spent), but we can still see which booking led to the jab.",
  await row(LOCK_REDEEM.code),
  { YsmfI: true, EbhPG: false, "8ewhF": LOCK_REDEEM.reservation_id, N0NHK: LOCK_REDEEM.ods });

// =====================================================================
section("12. Release — cancellation and did-not-attend");

await step({ name: "Release with the correct reservationId", rule: "Reserved -> Activated, all reservation fields cleared",
  why: "The patient cancelled or did not attend. The voucher must go straight back into circulation.",
  path: "/release", body: { code: LIFE, odsCode: ODS_A, reservationId: RES_ID },
  expect: { status: 200, code: "voucher_reservation_released" } });

prove("Glide is correctly reverted by a release",
  "Reserved=false and EVERY reservation column is emptied",
  "Glide's cheap PATCH silently ignores empty values, so clearing goes through the mutations endpoint. Without that, a release left the id, ODS, deadline and appointment stranded on the row.",
  await row(LIFE), { EbhPG: false, "8ewhF": "", N0NHK: "", "3Ut4G": "", s08CS: "", m7dYW: "", gwS5p: "", YsmfI: "" });

await step({ name: "...and it is immediately re-bookable by the OTHER pharmacy",
  rule: "A released voucher returns to the pool",
  why: "The whole point of release: the slot frees up so someone else can have it.",
  path: "/reserve", body: { redemption_code: LIFE, odsCode: ODS_B, appointmentDate: in_days(10) },
  expect: { status: 200, code: "voucher_successfully_reserved" } });

await step({ name: "Release with the WRONG reservationId is refused",
  rule: "Only the booking that holds the voucher may release it",
  why: "Otherwise any caller could cancel someone else's appointment.",
  path: "/release", body: { code: LOCK_HELD.code, reservationId: "not-your-booking" },
  expect: { status: 409, code: "reservation_mismatch" } });

await step({ name: "Releasing a voucher that was never reserved", rule: "There must be something to release",
  why: "Tells BeWell its state is out of sync rather than silently doing nothing.",
  path: "/release", body: { code: NEVER_RESERVED, reservationId: "no-such-booking" },
  expect: { status: 404, code: "reservation_not_found" } });

await step({ name: "A no-ODS reservation CAN still be released (the escape hatch)",
  rule: "Release is always available to un-stick a fail-closed voucher",
  why: "Fail-closed must never mean permanently stuck. Releasing it returns the voucher to normal service.",
  path: "/release", body: { code: NOODS_RELEASE.code, reservationId: NOODS_RELEASE.reservation_id },
  expect: { status: 200, code: "voucher_reservation_released" } });

await step({ name: "...and once released it redeems normally again", rule: "A freed voucher behaves like any other",
  why: "Closes the loop: fail-closed is a temporary block, not a death sentence.",
  path: "/redeem", body: { voucher_code: NOODS_RELEASE.code, pharmacy_code: ODS_B },
  expect: { status: 200, code: "voucher_successfully_redeemed" } });

// tidy: leave the lifecycle voucher free for the next run
const tail = await raw("/validate", { body: { code: LIFE } });
if (tail.body?.data?.reserved) {
  await raw("/release", { body: { code: LIFE, reservationId: tail.body.data.reservationId } });
}

// =====================================================================
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

writeFileSync("test-data/e2e-results.json",
  JSON.stringify({ base: BASE, ran_at: new Date().toISOString(), passed, failed, results }, null, 2) + "\n");

console.log(`\n${"=".repeat(62)}`);
console.log(`${passed} passed, ${failed} failed  (${results.length} scenarios)`);
console.log(`evidence -> test-data/e2e-results.json`);
console.log(`${"=".repeat(62)}\n`);
process.exit(failed === 0 ? 0 : 1);

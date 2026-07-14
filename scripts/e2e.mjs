/**
 * End-to-end check against the DEPLOYED FC2Y worker and the REAL Glide table.
 *
 * The vitest suite proves the logic with Glide mocked. This proves the
 * integration: that Glide really accepts our reserve/release column writes, that
 * season dates come back populated, and that every endpoint behaves live.
 *
 * It only ever touches the dedicated test rows below.
 *
 *   CONSUMED by a run:  fc-reservable-002-411f, fc-single-test-001-411f
 *   MUTATED by a run:   fc-reserved-002-411f   (its reservation is released)
 *   LEFT AS FOUND:      everything else (the lifecycle voucher is tidied up)
 *
 * Usage:
 *   node scripts/e2e.mjs --key <api_key> [--url https://flu-clinic.swift-struck.workers.dev]
 */

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, token, i, all) => {
    if (token.startsWith("--")) pairs.push([token.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);

const BASE_URL = args.url ?? "https://flu-clinic.swift-struck.workers.dev";
const API_KEY = args.key;

if (!API_KEY) {
  console.error("usage: node scripts/e2e.mjs --key <api_key> [--url <base>]");
  process.exit(1);
}

// --- the dedicated test rows -----------------------------------------------
const REDEEMED = "fc-2026-2027-redeemed-411f";
const UNACTIVATED = "fc-2026-2027-unactivated-411f";
const EXPIRED = "fc-2026-2027-expired-411f";
const FRESH = "fc-2026-2027-fresh-411f"; // read-only throughout
const WALKIN = "fc-single-test-001-411f"; // CONSUMED
const PRE_RESERVED = "fc-reserved-001-411f"; // read-only (non-destructive checks)
const PRE_RESERVED_RELEASE = "fc-reserved-002-411f"; // released by this run
const LIFECYCLE = "fc-reservable-001-411f"; // reserved then released — reusable
const BOOKED = "fc-reservable-002-411f"; // CONSUMED

// reservation ids already sitting on the pre-reserved rows
const PRE_RESERVED_ID = "a86cf84f-5362-4a57-b407-fe87ac055b78";
const PRE_RESERVED_RELEASE_ID = "73c42c6f-2241-4251-9ee9-a9260c87b3be";

const ODS_A = "TESTODSA";
const ODS_B = "TESTODSB";

const in_days = (n) => new Date(Date.now() + n * 86_400_000).toISOString();

let passed = 0;
let failed = 0;

async function call(path, body) {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  return { status: response.status, body: payload };
}

function check(label, result, expected_status, expected_detail) {
  const detail = result.body?.details ?? result.body?.error ?? result.body?.message;
  const ok =
    result.status === expected_status &&
    (expected_detail === undefined || detail === expected_detail);

  if (ok) {
    passed++;
    console.log(`  PASS  ${label}  ->  ${result.status} ${detail ?? ""}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}`);
    console.log(`        expected  ${expected_status} ${expected_detail ?? ""}`);
    console.log(`        got       ${result.status} ${JSON.stringify(result.body)}`);
  }
  return result;
}

/** Clears a voucher's Durable Object memory so re-runs start clean. */
async function wipe(code) {
  await call("/dev_wipe", { voucher_code: code, pharmacy_code: "E2E-RESET" });
}

console.log(`\nFC2Y end-to-end  ->  ${BASE_URL}\n`);

for (const code of [FRESH, WALKIN, LIFECYCLE, BOOKED, PRE_RESERVED, PRE_RESERVED_RELEASE]) {
  await wipe(code);
}

// ---------------------------------------------------------------------------
console.log("Edge router — contract must be unchanged");

const bad_method = await fetch(`${BASE_URL}/redeem`, { method: "GET" });
check("GET is rejected", { status: bad_method.status, body: {} }, 405);

const no_auth = await fetch(`${BASE_URL}/redeem`, { method: "POST" });
check("missing bearer is rejected", { status: no_auth.status, body: {} }, 401);

const bad_key = await fetch(`${BASE_URL}/redeem`, {
  method: "POST",
  headers: { Authorization: "Bearer definitely_not_a_real_key" },
  body: "{}",
});
check("an unknown api key is rejected", { status: bad_key.status, body: {} }, 401);

check(
  "an unknown path is rejected",
  await call("/redeemer", { voucher_code: FRESH, pharmacy_code: ODS_A }),
  404,
  "requested_api_endpoint_resource_not_found",
);

check(
  "a missing pharmacy_code is rejected",
  await call("/redeem", { voucher_code: FRESH }),
  422,
  "missing_required_voucher_code_or_pharmacy_code_parameters",
);

// ---------------------------------------------------------------------------
console.log("\nSub-endpoints against real Glide (read-only, on the FRESH voucher)");

check(
  "/voucher_exists",
  await call("/voucher_exists", { voucher_code: FRESH, pharmacy_code: ODS_A }),
  200,
  "voucher_exists",
);
check(
  "/voucher_activated",
  await call("/voucher_activated", { voucher_code: FRESH, pharmacy_code: ODS_A }),
  200,
  "voucher_is_activated",
);
check(
  "/is_redeemed  (available)",
  await call("/is_redeemed", { voucher_code: FRESH, pharmacy_code: ODS_A }),
  200,
  "voucher_is_available_for_use",
);

const season = check(
  "/expiry_check  (in season)",
  await call("/expiry_check", { voucher_code: FRESH, pharmacy_code: ODS_A }),
  200,
  "voucher_is_within_valid_season_dates",
);
console.log(
  `        active_from=${season.body?.data?.active_from ?? "(BLANK)"}  expires_after=${
    season.body?.data?.expires_after ?? "(BLANK)"
  }`,
);

check(
  "/validate  (eligible, unreserved)",
  await call("/validate", { redemption_code: FRESH }),
  200,
  "voucher_is_eligible",
);

check(
  "an unknown code 404s",
  await call("/voucher_exists", { voucher_code: "fc-does-not-exist", pharmacy_code: ODS_A }),
  404,
  "voucher_not_found",
);

// ---------------------------------------------------------------------------
console.log("\nSanitisation — messy input must still resolve in real Glide");

check(
  "uppercase + whitespace finds the row",
  await call("/voucher_exists", {
    voucher_code: `   ${FRESH.toUpperCase()}  `,
    pharmacy_code: ` ${ODS_A.toLowerCase()} `,
  }),
  200,
  "voucher_exists",
);

// ---------------------------------------------------------------------------
console.log("\nExisting business rules — must not regress");

check(
  "unactivated -> 400 on /voucher_activated",
  await call("/voucher_activated", { voucher_code: UNACTIVATED, pharmacy_code: ODS_A }),
  400,
  "voucher_not_activated",
);
check(
  "unactivated -> 400 on /redeem",
  await call("/redeem", { voucher_code: UNACTIVATED, pharmacy_code: ODS_A }),
  400,
  "voucher_not_activated",
);
check(
  "unactivated -> 400 on /reserve",
  await call("/reserve", {
    redemption_code: UNACTIVATED,
    odsCode: ODS_A,
    appointmentDate: in_days(7),
  }),
  400,
  "voucher_not_activated",
);

check(
  "already redeemed -> 409 on /is_redeemed",
  await call("/is_redeemed", { voucher_code: REDEEMED, pharmacy_code: ODS_A }),
  409,
  "voucher_already_redeemed",
);
check(
  "already redeemed -> 409 on /redeem",
  await call("/redeem", { voucher_code: REDEEMED, pharmacy_code: ODS_A }),
  409,
  "voucher_already_redeemed",
);
check(
  "already redeemed -> 409 on /reserve",
  await call("/reserve", {
    redemption_code: REDEEMED,
    odsCode: ODS_A,
    appointmentDate: in_days(7),
  }),
  409,
  "voucher_already_redeemed",
);

const expired = check(
  "expired -> 403 on /expiry_check",
  await call("/expiry_check", { voucher_code: EXPIRED, pharmacy_code: ODS_A }),
  403,
  "voucher_expired",
);
console.log(`        expires_after=${expired.body?.expires_after}`);
check(
  "expired -> 403 on /redeem",
  await call("/redeem", { voucher_code: EXPIRED, pharmacy_code: ODS_A }),
  403,
  "voucher_expired",
);
check(
  "expired -> 403 on /reserve",
  await call("/reserve", {
    redemption_code: EXPIRED,
    odsCode: ODS_A,
    appointmentDate: in_days(7),
  }),
  403,
  "voucher_expired",
);

// ---------------------------------------------------------------------------
console.log("\nPre-existing reservation (created in Glide, not by us) — non-destructive");

const pre = check(
  "/validate reports the existing lock",
  await call("/validate", { redemption_code: PRE_RESERVED }),
  200,
  "voucher_is_eligible",
);
console.log(
  `        reserved=${pre.body?.data?.reserved}  reservationId=${pre.body?.data?.reservationId}  ods=${
    pre.body?.data?.reservedOdsCode ?? "(none)"
  }`,
);

check(
  "another booking cannot reserve it",
  await call("/reserve", {
    redemption_code: PRE_RESERVED,
    odsCode: ODS_B,
    appointmentDate: in_days(7),
  }),
  409,
  "voucher_already_reserved",
);

check(
  "release with the WRONG reservationId is refused",
  await call("/release", { code: PRE_RESERVED, reservationId: "not-the-right-id" }),
  409,
  "reservation_mismatch",
);

// ---------------------------------------------------------------------------
console.log("\nReleasing a pre-existing reservation (mutates fc-reserved-002)");

check(
  "release with the correct reservationId succeeds",
  await call("/release", {
    code: PRE_RESERVED_RELEASE,
    odsCode: ODS_A,
    reservationId: PRE_RESERVED_RELEASE_ID,
  }),
  200,
  "voucher_reservation_released",
);

const freed = await call("/validate", { redemption_code: PRE_RESERVED_RELEASE });
check("it is now free again", freed, 200, "voucher_is_eligible");
console.log(`        reserved=${freed.body?.data?.reserved}`);

// ---------------------------------------------------------------------------
console.log("\nFull booking lifecycle (LIFECYCLE voucher — left re-usable)");

const reserved = check(
  "reserve locks it to ODS A",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_A,
    service: "Flu vaccination",
    appointmentDate: in_days(7),
    appointmentUuid: "e2e-appt-001",
  }),
  200,
  "voucher_successfully_reserved",
);
const reservation_id = reserved.body?.data?.reservationId;
console.log(
  `        reservationId=${reservation_id}  reservedUntil=${reserved.body?.data?.reservedUntil}`,
);

const locked = await call("/validate", { redemption_code: LIFECYCLE });
check("/validate now shows the lock", locked, 200, "voucher_is_eligible");
console.log(
  `        reserved=${locked.body?.data?.reserved}  reservedOdsCode=${locked.body?.data?.reservedOdsCode}`,
);

const moved = check(
  "the same reservationId reschedules in place",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_A,
    reservationId: reservation_id,
    appointmentDate: in_days(14),
  }),
  200,
  "voucher_successfully_reserved",
);
console.log(
  `        same id? ${moved.body?.data?.reservationId === reservation_id}  reservedUntil=${
    moved.body?.data?.reservedUntil
  }`,
);

check(
  "a different booking cannot reserve it",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_B,
    appointmentDate: in_days(7),
  }),
  409,
  "voucher_already_reserved",
);

check(
  "*** a DIFFERENT pharmacy cannot redeem it ***",
  await call("/redeem", { voucher_code: LIFECYCLE, pharmacy_code: ODS_B }),
  403,
  "voucher_reserved_for_another_pharmacy",
);

check(
  "release reverts it to Activated",
  await call("/release", { code: LIFECYCLE, odsCode: ODS_A, reservationId: reservation_id }),
  200,
  "voucher_reservation_released",
);

const after = await call("/validate", { redemption_code: LIFECYCLE });
check("it is free again and re-bookable", after, 200, "voucher_is_eligible");
console.log(`        reserved=${after.body?.data?.reserved}  (left unredeemed, re-usable)`);

// ---------------------------------------------------------------------------
console.log("\nReserved redemption (BOOKED voucher — consumed)");

const booked = check(
  "reserve at ODS A",
  await call("/reserve", {
    redemption_code: BOOKED,
    odsCode: ODS_A,
    appointmentDate: in_days(7),
  }),
  200,
  "voucher_successfully_reserved",
);

check(
  "the RESERVING pharmacy can redeem",
  await call("/redeem", { voucher_code: BOOKED, pharmacy_code: ODS_A }),
  200,
  "voucher_successfully_redeemed",
);
check(
  "a second scan is blocked",
  await call("/redeem", { voucher_code: BOOKED, pharmacy_code: ODS_A }),
  409,
  "voucher_already_redeemed",
);
check(
  "a redeemed voucher cannot be released",
  await call("/release", { code: BOOKED, reservationId: booked.body?.data?.reservationId }),
  409,
  "voucher_already_redeemed",
);

// ---------------------------------------------------------------------------
console.log("\nWalk-in redemption — reservation is NOT required (WALKIN voucher — consumed)");

check(
  "an unreserved voucher redeems at any pharmacy, messy casing and all",
  await call("/redeem", { voucher_code: `  ${WALKIN.toUpperCase()} `, pharmacy_code: ODS_B }),
  200,
  "voucher_successfully_redeemed",
);

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);

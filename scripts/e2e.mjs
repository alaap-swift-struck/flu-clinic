/**
 * End-to-end check against the DEPLOYED FC2Y worker and the REAL Glide table.
 *
 * The vitest suite proves the logic with Glide mocked. This proves the
 * integration: that Glide really accepts our column writes, that the reserve /
 * release columns behave, and that season dates come back populated.
 *
 * It writes real rows, so it only ever touches the throwaway test vouchers you
 * pass in. Three are needed because two of them get consumed:
 *
 *   LIFECYCLE  - validate / reserve / reschedule / cross-pharmacy / release.
 *                Left UNREDEEMED and re-usable.
 *   BOOKED     - reserve then redeem at the reserving pharmacy. CONSUMED.
 *   WALKIN     - redeemed with no reservation at all. CONSUMED.
 *
 * Usage:
 *   node scripts/e2e.mjs \
 *     --key   test_key_12345 \
 *     --lifecycle fc26-aaaa-1111 \
 *     --booked    fc26-bbbb-2222 \
 *     --walkin    fc26-cccc-3333 \
 *     [--url https://flu-clinic.swift-struck.workers.dev]
 */

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, token, i, all) => {
    if (token.startsWith("--")) pairs.push([token.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);

const BASE_URL = args.url ?? "https://flu-clinic.swift-struck.workers.dev";
const API_KEY = args.key;
const LIFECYCLE = args.lifecycle;
const BOOKED = args.booked;
const WALKIN = args.walkin;

if (!API_KEY || !LIFECYCLE || !BOOKED || !WALKIN) {
  console.error("missing args — see the usage block at the top of this file");
  process.exit(1);
}

const ODS_A = "TEST-ODS-A";
const ODS_B = "TEST-ODS-B";

// An appointment comfortably in the future, so the auto-release alarm stays pending.
const APPOINTMENT = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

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

/** Asserts the status code, and optionally the error/details string. */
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
    console.log(`        expected ${expected_status} ${expected_detail ?? ""}`);
    console.log(`        got      ${result.status} ${JSON.stringify(result.body)}`);
  }
  return result;
}

/** Clears a voucher's Durable Object memory so a re-run starts clean. */
async function wipe(code) {
  await call("/dev_wipe", { voucher_code: code, pharmacy_code: "E2E-RESET" });
}

console.log(`\nFC2Y end-to-end  ->  ${BASE_URL}\n`);

// ---------------------------------------------------------------------------
console.log("Edge router (contract must be unchanged)");

const bad_method = await fetch(`${BASE_URL}/redeem`, { method: "GET" });
check("GET is rejected", { status: bad_method.status, body: {} }, 405);

const no_auth = await fetch(`${BASE_URL}/redeem`, { method: "POST" });
check("missing bearer is rejected", { status: no_auth.status, body: {} }, 401);

check(
  "unknown path is rejected",
  await call("/redeemer", { voucher_code: LIFECYCLE, pharmacy_code: ODS_A }),
  404,
  "requested_api_endpoint_resource_not_found",
);

check(
  "missing pharmacy_code is rejected",
  await call("/redeem", { voucher_code: LIFECYCLE }),
  422,
  "missing_required_voucher_code_or_pharmacy_code_parameters",
);

// ---------------------------------------------------------------------------
console.log("\nSanitisation (real Glide lookup)");
await wipe(LIFECYCLE);

check(
  "messy casing + whitespace still finds the row",
  await call("/voucher_exists", {
    voucher_code: `  ${LIFECYCLE.toUpperCase()}  `,
    pharmacy_code: ` ${ODS_A.toLowerCase()} `,
  }),
  200,
  "voucher_exists",
);

// ---------------------------------------------------------------------------
console.log("\nSeason dates (are they actually populated?)");

const season = await call("/expiry_check", { voucher_code: LIFECYCLE, pharmacy_code: ODS_A });
check("voucher is in season", season, 200, "voucher_is_within_valid_season_dates");
console.log(
  `        active_from=${season.body?.data?.active_from ?? "(blank!)"}  expires_after=${
    season.body?.data?.expires_after ?? "(blank!)"
  }`,
);
if (!season.body?.data?.active_from) {
  console.log("        NOTE: blank season dates mean the expiry gate cannot enforce anything.");
}

// ---------------------------------------------------------------------------
console.log("\nBooking lifecycle (LIFECYCLE voucher — left unredeemed)");

check(
  "validate reports it eligible + unreserved",
  await call("/validate", { redemption_code: LIFECYCLE }),
  200,
  "voucher_is_eligible",
);

const reserved = check(
  "reserve locks it to ODS A",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_A,
    service: "Flu vaccination",
    appointmentDate: APPOINTMENT,
    appointmentUuid: "e2e-appt-001",
  }),
  200,
  "voucher_successfully_reserved",
);
const reservation_id = reserved.body?.data?.reservationId;
console.log(`        reservationId=${reservation_id}  reservedUntil=${reserved.body?.data?.reservedUntil}`);

const validated = await call("/validate", { redemption_code: LIFECYCLE });
check("validate now reports the lock", validated, 200, "voucher_is_eligible");
console.log(
  `        reserved=${validated.body?.data?.reserved}  reservedOdsCode=${validated.body?.data?.reservedOdsCode}`,
);

check(
  "reschedule with the same reservationId succeeds",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_A,
    reservationId: reservation_id,
    appointmentDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
  }),
  200,
  "voucher_successfully_reserved",
);

check(
  "a different booking cannot reserve it",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_B,
    appointmentDate: APPOINTMENT,
  }),
  409,
  "voucher_already_reserved",
);

check(
  "a different pharmacy cannot redeem it",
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

const after_release = await call("/validate", { redemption_code: LIFECYCLE });
check("validate shows it free again", after_release, 200, "voucher_is_eligible");
console.log(`        reserved=${after_release.body?.data?.reserved}`);

check(
  "it is immediately re-bookable by the other pharmacy",
  await call("/reserve", {
    redemption_code: LIFECYCLE,
    odsCode: ODS_B,
    appointmentDate: APPOINTMENT,
  }),
  200,
  "voucher_successfully_reserved",
);

// tidy up: leave the lifecycle voucher unreserved and unredeemed so it can be re-run
const rebooked = await call("/validate", { redemption_code: LIFECYCLE });
await call("/release", {
  code: LIFECYCLE,
  odsCode: ODS_B,
  reservationId: rebooked.body?.data?.reservationId,
});
console.log("        (tidied up — LIFECYCLE voucher left Activated and re-usable)");

// ---------------------------------------------------------------------------
console.log("\nReserved redemption (BOOKED voucher — consumed)");
await wipe(BOOKED);

const booked = check(
  "reserve at ODS A",
  await call("/reserve", {
    redemption_code: BOOKED,
    odsCode: ODS_A,
    appointmentDate: APPOINTMENT,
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
await wipe(WALKIN);

check(
  "an unreserved voucher redeems at any pharmacy, exactly as before",
  await call("/redeem", { voucher_code: `  ${WALKIN.toUpperCase()} `, pharmacy_code: ODS_B }),
  200,
  "voucher_successfully_redeemed",
);

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);

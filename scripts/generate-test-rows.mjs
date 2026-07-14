/**
 * Generates a Glide-importable CSV of test vouchers covering every endpoint and
 * every scenario, plus a JSON manifest that scripts/e2e-full.mjs drives.
 *
 *   node scripts/generate-test-rows.mjs
 *
 * Writes:
 *   test-data/fc2y-test-rows.csv   <- import this into the Glide voucher table
 *   test-data/fc2y-test-rows.json  <- the manifest the e2e runner reads
 *
 * Row IDs are deliberately omitted — Glide assigns those on import. Every voucher
 * code is already lowercase + trimmed, which the API now requires.
 */

import { mkdirSync, writeFileSync } from "node:fs";

// --- season windows (today is inside SEASON_IN only) ------------------------
const SEASON_IN = { from: "2025-06-01T12:00:00.000Z", until: "2026-12-01T12:00:00.000Z" };
const SEASON_EXPIRED = { from: "2025-06-01T12:00:00.000Z", until: "2026-06-01T12:00:00.000Z" };
const SEASON_FUTURE = { from: "2027-01-01T12:00:00.000Z", until: "2027-12-01T12:00:00.000Z" };

const APPOINTMENT_AT = "2026-08-15T10:00:00.000Z";
const RESERVED_UNTIL = "2026-08-15T12:00:00.000Z"; // appointment + the 120-min buffer
const RESERVING_ODS = "TESTODSA";

/** Stable, UUID-shaped reservation ids so the runner knows them without guessing. */
const reservation_id = (n) => `e2e00000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const FAMILIES = [
  {
    key: "fresh",
    count: 20,
    purpose: "activated, in-season, unreserved — walk-in redemption + read-only checks",
    build: () => ({ activated: true, season: SEASON_IN }),
  },
  {
    key: "reservable",
    count: 25,
    purpose: "the full booking lifecycle: validate, reserve, reschedule, ODS lock, release",
    build: () => ({ activated: true, season: SEASON_IN }),
  },
  {
    key: "concurrency",
    count: 10,
    purpose: "20-simultaneous-scan stress test — exactly one winner per voucher",
    build: () => ({ activated: true, season: SEASON_IN }),
  },
  {
    key: "redeemed",
    count: 8,
    purpose: "already redeemed -> 409 voucher_already_redeemed",
    build: () => ({ activated: true, redeemed: true, season: SEASON_IN }),
  },
  {
    key: "unactivated",
    count: 8,
    purpose: "never activated -> 400 voucher_not_activated",
    build: () => ({ activated: false, season: SEASON_IN }),
  },
  {
    key: "expired",
    count: 8,
    purpose: "season already ended -> 403 voucher_expired",
    build: () => ({ activated: true, season: SEASON_EXPIRED }),
  },
  {
    key: "future",
    count: 8,
    purpose: "season has not opened -> 403 voucher_not_yet_valid",
    build: () => ({ activated: true, season: SEASON_FUTURE }),
  },
  {
    key: "reserved-ods",
    count: 12,
    purpose: "reserved in Glide WITH an ODS -> lock enforced; releasable by id",
    build: (n) => ({
      activated: true,
      season: SEASON_IN,
      reserved: true,
      reservation_id: reservation_id(n),
      ods: RESERVING_ODS,
    }),
  },
  {
    key: "reserved-noods",
    count: 12,
    purpose: "reserved in Glide with NO ODS -> fail closed, 403 voucher_reservation_ods_missing",
    build: (n) => ({
      activated: true,
      season: SEASON_IN,
      reserved: true,
      reservation_id: reservation_id(1000 + n),
      ods: "",
    }),
  },
];

// --- exact Glide column headers (Row ID omitted — Glide assigns it) ---------
const HEADERS = [
  "Activation / Activated",
  "Activation / Activation Code",
  "Activation / Timestamp",
  "Redemption / Redeemed",
  "Redemption / Voucher Code",
  "Redemption / Timestamp",
  "Reserve and release / Reserved",
  "Reserve and release / Reservation ID",
  "Reserve and release / Reservation ODS code",
  "Reserve and release / Reservation expiry timestamp",
  "Reserve and release / Reservation service description",
  "Reserve and release / Reservation appointment timestmap",
  "Reserve and release / Reservation appointment ID",
  "Patient / E-Mail",
  "Patient / Name",
  "🛒 Order / id",
  "🏥 Group / Code",
  "🏥 Pharmacy / Approved pharmacy row IDs csv",
  "🏥 Pharmacy / Code from API request",
  "💼 Client / id",
  "🗓️ Season / id",
  "🗓️ Season / Season",
  "🗓️ Season / Active from",
  "🗓️ Season / Expires after",
  "📝 Log / Created on",
  "⭕️/PatientInput/Opt-Out",
  "⭕️/ ConciliationInput/provisionId",
  "⭕️/ ConciliationInput/provisionDate",
];

const csv_cell = (value) => {
  const text = value ?? "";
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const rows = [];
const manifest = {};
let counter = 0;

for (const family of FAMILIES) {
  manifest[family.key] = { purpose: family.purpose, codes: [], reservations: {} };

  for (let n = 1; n <= family.count; n++) {
    counter++;
    const spec = family.build(counter);
    const code = `fc-e2e-${family.key}-${String(n).padStart(3, "0")}`;

    manifest[family.key].codes.push(code);
    if (spec.reserved) {
      manifest[family.key].reservations[code] = {
        reservationId: spec.reservation_id,
        odsCode: spec.ods || null,
      };
    }

    const record = {
      "Activation / Activated": spec.activated ? "TRUE" : "",
      "Redemption / Redeemed": spec.redeemed ? "TRUE" : "",
      "Redemption / Voucher Code": code,
      "Reserve and release / Reserved": spec.reserved ? "TRUE" : "",
      "Reserve and release / Reservation ID": spec.reserved ? spec.reservation_id : "",
      "Reserve and release / Reservation ODS code": spec.reserved ? spec.ods : "",
      "Reserve and release / Reservation expiry timestamp": spec.reserved ? RESERVED_UNTIL : "",
      "Reserve and release / Reservation service description": spec.reserved
        ? "Flu vaccination"
        : "",
      "Reserve and release / Reservation appointment timestmap": spec.reserved ? APPOINTMENT_AT : "",
      "Reserve and release / Reservation appointment ID": spec.reserved
        ? `e2e-appt-${String(counter).padStart(4, "0")}`
        : "",
      "🗓️ Season / Active from": spec.season.from,
      "🗓️ Season / Expires after": spec.season.until,
    };

    rows.push(HEADERS.map((h) => csv_cell(record[h])).join(","));
  }
}

mkdirSync("test-data", { recursive: true });
writeFileSync("test-data/fc2y-test-rows.csv", [HEADERS.map(csv_cell).join(","), ...rows].join("\n") + "\n");
writeFileSync("test-data/fc2y-test-rows.json", JSON.stringify(manifest, null, 2) + "\n");

console.log(`wrote ${rows.length} rows -> test-data/fc2y-test-rows.csv\n`);
for (const [key, family] of Object.entries(manifest)) {
  console.log(`  ${String(family.codes.length).padStart(3)}  fc-e2e-${key}-*  — ${family.purpose}`);
}
console.log("\nAll codes are lowercase + trimmed. Row IDs are left for Glide to assign.");

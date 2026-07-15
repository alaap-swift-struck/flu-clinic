# FC2Y Redemption API — Reference

The Flu Clinic 2 You (FC2Y) API validates and redeems digital flu-vaccine vouchers in real time,
and manages optional pharmacy reservations for booking portals (BeWell).

- **Base URL:** `https://flu-clinic.swift-struck.workers.dev`
- **Method:** `POST` only (anything else → `405 method_not_allowed`)
- **Auth:** `Authorization: Bearer <api_key>` — one key per provider group
- **Body:** `application/json`

> This document describes the deployed behaviour, verified end-to-end against the live worker and
> the real Glide table (see `test-data/api-behaviour-report.html`).

---

## Voucher lifecycle

```
Available ──▶ Activated ──▶ [Reserved] ──▶ Redeemed
                  ▲              │
                  └──────────────┘
             /release or auto-release
```

`Reserved` is an **optional** lock. A voucher never has to be reserved to be redeemed — walk-in
redemption is unchanged. Reserving only adds one rule: while a voucher is held, **only the reserving
pharmacy (ODS) may redeem it.**

---

## Request conventions

**Field aliases.** Both vocabularies are accepted, so neither the pharmacy integrations nor BeWell
have to change:

| Canonical | Also accepted |
|---|---|
| `voucher_code` | `redemption_code`, `code` |
| `pharmacy_code` | `odsCode`, `ods_code` |
| `reservation_id` | `reservationId` |
| `appointment_date` | `appointmentDate` |
| `appointment_uuid` | `appointmentUuid` |

**Sanitisation.** Voucher codes are trimmed and **lowercased**; ODS codes are trimmed and
**uppercased**. You do not need to normalise casing or whitespace on your side.

**Response envelopes.**
- Success: `{ "status": "success", "message": "<code>", "data": { … } }`
- Edge / routing error: `{ "error": "<code>" }`
- Business-logic error: `{ "error": "business_logic_violation", "details": "<code>" }`
  (a `403` season error also carries `active_from` and `expires_after`).

---

## Endpoints

### `POST /redeem`
Permanently marks a voucher Redeemed. Gates, in order:

`exists (404)` → `spent-cache (409)` → `activated (400)` → `not-redeemed (409)` →
`in season (403)` → **`reservation / ODS lock (403)`** → redeem.

The reservation/ODS check runs **last**. If the voucher is not reserved, it is a walk-in and passes
straight through. If reserved, the redeeming ODS must match the lock.

- **Required:** `voucher_code`, `pharmacy_code`
- **200:** `{ "status":"success", "code":200, "message":"voucher_successfully_redeemed", "data":{ "redeemed_at":"…Z" } }`
- **Errors:** `404 voucher_not_found` · `409 voucher_already_redeemed` · `400 voucher_not_activated` ·
  `403 voucher_expired` / `voucher_not_yet_valid` · `403 voucher_reserved_for_another_pharmacy` ·
  `403 voucher_reservation_ods_missing`

### `POST /validate`
Read-only eligibility for a booking portal. Runs exists → not-redeemed → activated → in-season and
reports reservation state. Never locks or mutates.

- **Required:** `voucher_code`
- **200:** `{ "status":"success", "message":"voucher_is_eligible", "data":{ "activated":true, "redeemed":false, "reserved":false, "reservationId":null, "reservedOdsCode":null, "reservedUntil":null, "active_from":"…", "expires_after":"…" } }`
- **Errors:** `400 voucher_not_activated` · `409 voucher_already_redeemed` · `403 voucher_expired` / `voucher_not_yet_valid` · `404 voucher_not_found`

### `POST /reserve`
Locks a voucher to one pharmacy for a booking (Activated → Reserved).

- **Required:** `voucher_code`, `pharmacy_code` (ODS), `appointment_date`
- **Optional:** `reservation_id` (to **reschedule** an existing booking in place), `service`, `appointment_uuid`
- **200:** `{ "status":"success", "code":200, "message":"voucher_successfully_reserved", "data":{ "reservationId":"…", "reservedUntil":"…Z", "odsCode":"…", "appointmentDate":"…Z" } }`
  - `reservedUntil` = `appointment_date` + `AUTO_RELEASE_BUFFER_MINUTES` (default 120).
- **Errors:** `400 voucher_not_activated` · `409 voucher_already_redeemed` · `403 voucher_expired` / `voucher_not_yet_valid` ·
  `422 invalid_appointment_date` · `409 voucher_already_reserved` (held by a different booking)

**Reschedule:** call `/reserve` again with the same `reservationId` — the timestamps move, the id does
not, and no duplicate reservation is created.

### `POST /release`
Cancellation / did-not-attend. Reverts Reserved → Activated so the voucher can be re-booked.

- **Required:** `voucher_code`, `reservation_id`
- **Optional:** `pharmacy_code` (ODS)
- **200:** `{ "status":"success", "code":200, "message":"voucher_reservation_released", "data":{ "voucher_code":"…", "reservationId":"…" } }`
- **Errors:** `409 voucher_already_redeemed` (can't revert a spent voucher) · `404 reservation_not_found` · `409 reservation_mismatch`

**Auto-release:** an un-redeemed reservation is released automatically `AUTO_RELEASE_BUFFER_MINUTES`
after the appointment, so a no-show never strands a voucher.

### Read-only helper endpoints
Each requires `voucher_code` + `pharmacy_code`.

| Endpoint | 200 message | Failure |
|---|---|---|
| `POST /voucher_exists` | `voucher_exists` (returns the row) | `404 voucher_not_found` |
| `POST /voucher_activated` | `voucher_is_activated` | `400 voucher_not_activated` |
| `POST /is_redeemed` | `voucher_is_available_for_use` | `409 voucher_already_redeemed` |
| `POST /expiry_check` | `voucher_is_within_valid_season_dates` (returns dates) | `403 voucher_expired` / `voucher_not_yet_valid` |

### `POST /dev_wipe` (internal, non-production)
Wipes a voucher's Durable Object local memory (the `is_spent` note and reservation mirror). Used by
the test harness to reset between runs. Not part of the integration contract.

---

## Full response matrix

**Edge / routing** — `{ "error": "<code>" }`

| Status | Code |
|---|---|
| 405 | `method_not_allowed` |
| 401 | `missing_or_malformed_bearer_auth_header` |
| 401 | `unauthorized_api_access_credential_token` |
| 404 | `requested_api_endpoint_resource_not_found` |
| 422 | `missing_required_voucher_code_or_pharmacy_code_parameters` (the six original endpoints) |
| 422 | `missing_required_voucher_code_parameter` (`/validate`) |
| 422 | `missing_required_reserve_parameters` (`/reserve`) |
| 422 | `missing_required_release_parameters` (`/release`) |
| 422 | `invalid_appointment_date` (`/reserve`) |
| 500 | `global_edge_network_router_timeout` |

**Business logic** — `{ "error": "business_logic_violation", "details": "<code>" }`

| Status | Details | Meaning |
|---|---|---|
| 404 | `voucher_not_found` | code not in Glide |
| 400 | `voucher_not_activated` | patient never claimed it |
| 409 | `voucher_already_redeemed` | already spent (also blocks reserve + release) |
| 403 | `voucher_not_yet_valid` | before the season start (dates attached) |
| 403 | `voucher_expired` | after the season end (dates attached) |
| 403 | `voucher_reserved_for_another_pharmacy` | held by a different ODS |
| 403 | `voucher_reservation_ods_missing` | held with no ODS on record — fail closed |
| 409 | `voucher_already_reserved` | held by a different booking |
| 404 | `reservation_not_found` | nothing to release |
| 409 | `reservation_mismatch` | wrong reservationId on release |
| 500 | `internal_durable_object_server_crash` | upstream failure |

---

## Internal / operational notes (team)

**Glide column map** (voucher table): `ucdcA` code · `PRjtB` activated · `YsmfI` redeemed ·
`rwt65` redeem timestamp · `Ng3Pu` redeeming pharmacy · `P5Ba6`/`TACyQ` season start/end ·
`EbhPG` reserved · `8ewhF` reservation id · `N0NHK` reservation ODS · `3Ut4G` reserved-until ·
`s08CS` service · `m7dYW` appointment time · `gwS5p` appointment id · `$rowID` V2 patch target.

**Two Glide APIs:** reads + clears go through the Function API (`api.glideapp.io` — `queryTables`,
`mutateTables`); cheap sets go through the V2 REST API (`api.glideapps.com` — PATCH). Clearing must
use the Function API because the V2 PATCH silently ignores empty values.

**Concurrency:** one Durable Object per voucher code (`idFromName`) serialises all operations on that
code, so the same voucher can never be redeemed twice at once.

**Rollback:** `npx wrangler rollback` restores the previous deployed version in seconds.

See `README.md` for architecture, `architecture-blueprint.html` for the interactive map, and
`scripts/e2e-full.mjs` for the executable behaviour suite.

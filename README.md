# Flu Clinic 2 You (FC2Y) — Redemption API

Cloudflare Worker that validates and redeems digital flu-vaccine vouchers in real time,
backed by Glide as the source of truth. A per-voucher Durable Object (`VoucherDO`) acts as a
single-threaded mutex turnstile so the same code can never be double-spent.

**Full API contract:** [docs/api-reference.md](docs/api-reference.md) · **Interactive map:**
`architecture-blueprint.html` · **Verified behaviour:** `test-data/api-behaviour-report.html`

## Architecture

```
Client (pharmacy / BeWell)
      │  POST + Bearer token
      ▼
Edge Worker  ── auth via KV (AUTH_KEYS) ── sanitises code ── routes by path
      │  idFromName(voucher_code)
      ▼
VoucherDO (one per code) ── mutex queue ── local "is_spent" cache ── 5-min alarm
      │
      ▼
Glide ── V1 SQL read (find row + $rowID) ── V2 PATCH (mutate)
```

## Bindings

| Binding | Type | Value |
|---|---|---|
| `AUTH_KEYS` | KV namespace | `fc2y_api_keys` (`aaf6381a…`) — Bearer key "guest list" |
| `VOUCHER_DO` | Durable Object | class `VoucherDO` |
| `GLIDE_APP_ID` / `GLIDE_TEAM_KEY` / `GLIDE_TABLE_ID` | secrets | set on the deployed worker; local via `.dev.vars` |

## Voucher lifecycle

```
Available ──▶ Activated ──▶ [Reserved] ──▶ Redeemed
                  ▲              │
                  └──────────────┘
             /release or auto-release
```

`Reserved` is an **optional** lock used by booking portals (BeWell). A voucher never has to be
reserved in order to be redeemed — walk-in redemption is unchanged. Reserving adds exactly one
rule: while held, only the reserving pharmacy (ODS) may redeem it.

## Endpoints (all `POST`, Bearer auth)

Codes are accepted as `voucher_code` | `redemption_code` | `code`; pharmacies as
`pharmacy_code` | `odsCode`. Codes are trimmed + lowercased; ODS codes trimmed + uppercased.

| Path | Purpose | Required | Writes Glide? |
|---|---|---|---|
| `/redeem` | Existing gates, **plus** the ODS lock if reserved → Redeemed | code, ods | yes |
| `/validate` | Read-only eligibility + reservation state (all four checks at once) | code | no |
| `/reserve` | Activated → Reserved. Same reservationId reschedules in place | code, ods, appointmentDate | yes |
| `/release` | Reserved → Activated (cancel / no-show) | code, reservationId | yes |
| `/voucher_exists` | Existence check | code, ods | no |
| `/voucher_activated` | Activation check (`PRjtB`) | code, ods | no |
| `/is_redeemed` | Availability check (`YsmfI` + local cache) | code, ods | no |
| `/expiry_check` | Season-window check (`P5Ba6`/`TACyQ`) | code, ods | no |
| `/dev_wipe` | Dev-only: wipe a DO's local memory | code, ods | no |

An un-redeemed reservation is **auto-released** by the Durable Object's alarm
`AUTO_RELEASE_BUFFER_MINUTES` (default 120) after the appointment, so a no-show never strands a
voucher.

## Glide column map (voucher table)

See the `COLS` map at the top of `src/worker.js` — the single source of truth.

`ucdcA` code · `PRjtB` activated · `YsmfI` redeemed · `rwt65` redeem timestamp ·
`Ng3Pu` pharmacy on redeem · `P5Ba6`/`TACyQ` season start/end · `$rowID` V2 patch target ·
`EbhPG` reserved · `8ewhF` reservation id · `N0NHK` reservation ODS · `3Ut4G` reserved-until ·
`s08CS` service · `m7dYW` appointment time · `gwS5p` appointment id.

## Test

```bash
npm test
```

Runs the real worker and the real Durable Object in Cloudflare's runtime (vitest-pool-workers)
against a stateful in-memory fake of Glide — no credentials, nothing live touched. Covers the
router contract, sanitisation, every pre-existing business rule, the 20-simultaneous-scan
concurrency stress test, walk-in redemption, the full reserve/reschedule/release lifecycle, the
cross-pharmacy ODS lock, and auto-release.

## Develop

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in the GLIDE_* secrets
npm run dev:remote               # runs on the edge against real KV + Glide
```

## Status

`src/worker.js` is a faithful baseline mirror of the live worker (deployed 2026-06-03).
The active sprint (sanitisation + reserve/release for BeWell) is planned in
`.claude/plans/…-quizzical-aurora.md`. Rollback of production is always available via
Cloudflare's Worker version history (`wrangler rollback`).

# Flu Clinic 2 You (FC2Y) — Redemption API

Cloudflare Worker that validates and redeems digital flu-vaccine vouchers in real time,
backed by Glide as the source of truth. A per-voucher Durable Object (`VoucherDO`) acts as a
single-threaded mutex turnstile so the same code can never be double-spent.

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

## Endpoints (all `POST`, Bearer auth, body `{ voucher_code, pharmacy_code }`)

| Path | Purpose | Writes Glide? |
|---|---|---|
| `/redeem` | Validate (exists → activated → not-redeemed → in-season) then mark Redeemed | yes |
| `/voucher_exists` | Existence check | no |
| `/voucher_activated` | Activation check (`PRjtB`) | no |
| `/is_redeemed` | Availability check (`YsmfI` + local cache) | no |
| `/expiry_check` | Season-window check (`P5Ba6`/`TACyQ`) | no |
| `/dev_wipe` | Dev-only: wipe a DO's local memory | no |

## Glide column map (voucher table)

`ucdcA` code · `PRjtB` activated · `YsmfI` redeemed · `P5Ba6`/`TACyQ` season start/end ·
`Ng3Pu` pharmacy on redeem · `rwt65` redeem timestamp · `$rowID` V2 patch target.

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

/**
 * Builds architecture-blueprint.html — an interactive, pan/zoom map of the FC2Y
 * API — from the architecture_blueprint skill's generic renderer.
 *
 *   node scripts/build-blueprint.mjs
 *
 * FC2Y is a single Worker + one Durable Object + Glide (not a Brimba multi-worker
 * app), so the MODEL below is hand-built to reflect THIS system honestly, using
 * the building analogy the project already uses: the Bouncer (Edge Worker) at the
 * door, one Cashier till per voucher (the Durable Object), and Glide as the filing
 * cabinet / source of truth.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TEMPLATE = join(
  homedir(),
  ".claude/skills/architecture_blueprint/assets/blueprint-template.html",
);

const MODEL = {
  title: "Flu Clinic 2 You — Redemption API blueprint",
  colors: {
    client: "#5B8DEF",
    gateway: "#2BB0A6",
    cashier: "#E8A24E",
    glide: "#9B87F5",
    store: "#E07BB0",
    doc: "#8A93A3",
    planned: "#6B7686",
  },
  cat: {
    client: "Who calls in",
    gateway: "Front desk (the Bouncer)",
    cashier: "Per-voucher till (the Cashier)",
    glide: "Glide — source of truth",
    store: "Fast edge memory",
    doc: "Code & docs",
    planned: "Coming soon",
  },
  legend: ["client", "gateway", "cashier", "glide", "store", "doc"],
  tabs: [
    { v: "how", label: "How it works", icon: "ti-route" },
    { v: "data", label: "Where data lives", icon: "ti-database" },
    { v: "code", label: "Where the code lives", icon: "ti-folder" },
  ],
  walkthroughView: "how",

  nodes: {
    client_pharmacy: {
      h: "A pharmacy scans a code",
      t: "Pharmacy software — HTTPS POST",
      c: "client",
      i: "ti-building-store",
      f: "",
      d: "The everyday caller: a pharmacist enters a voucher code to redeem it. Sends just the code and its branch (ODS) code with a Bearer key. Walk-in redemptions never touch reservations.",
    },
    client_bewell: {
      h: "BeWell books a slot",
      t: "Booking portal — HTTPS POST",
      c: "client",
      i: "ti-calendar-event",
      f: "",
      d: "The third-party booking portal. Calls /validate to check eligibility, /reserve to hold a voucher for one pharmacy, and /release to cancel. Speaks its own field names (redemption_code, odsCode) which the worker accepts as aliases.",
    },
    worker: {
      h: "Checks who's calling, then routes",
      t: "Edge Worker — the Bouncer",
      c: "gateway",
      i: "ti-shield-check",
      f: "src/worker.js",
      d: "The only public door. Rejects anything that isn't a POST with a valid Bearer key, trims + lowercases the voucher code, matches one of 9 routes, then hands the request to that voucher's own till. Stateless — it decides nothing about the voucher itself.",
    },
    kv: {
      h: "The guest list of API keys",
      t: "AUTH_KEYS — Cloudflare KV",
      c: "store",
      i: "ti-key",
      f: "wrangler.jsonc",
      d: "A fast, globally-distributed list of valid Bearer keys (namespace fc2y_api_keys), one per provider group. The Bouncer checks every request against it in milliseconds. Revoking a key is just deleting it here.",
    },
    cashier: {
      h: "One till per voucher code",
      t: "VoucherDO — Durable Object",
      c: "cashier",
      i: "ti-lock-square-rounded",
      f: "src/worker.js",
      d: "Cloudflare guarantees exactly one of these exists per voucher code (idFromName). It processes requests for that code strictly one-at-a-time through a mutex queue, so the same voucher can never be redeemed twice at once — the race condition the whole design exists to kill.",
    },
    do_mem: {
      h: "The till's sticky notes",
      t: "DO local storage — is_spent + reservation",
      c: "store",
      i: "ti-note",
      f: "src/worker.js",
      d: "Tiny notes the till keeps on its own zero-latency disk: 'is_spent' after a redemption (blocks a re-scan in ~2ms) and a mirror of the current reservation (beats Glide's sync lag). A single alarm wipes them clean — or auto-releases a no-show.",
    },
    glide_fn: {
      h: "SQL read, and clears",
      t: "Function API — api.glideapp.io",
      c: "glide",
      i: "ti-search",
      f: "src/worker.js",
      d: "The pricier Glide API. queryTables runs the SQL lookup by voucher code (find the row + its hidden $rowID); mutateTables empties cells on release. The only API that can blank a field.",
    },
    glide_rest: {
      h: "Cheap, fast writes",
      t: "V2 REST API — api.glideapps.com",
      c: "glide",
      i: "ti-bolt",
      f: "src/worker.js",
      d: "A single PATCH by row id, ~1000x cheaper. Sets values on reserve and redeem. Fast — but it can only SET a cell, never empty one, which is why clearing uses the Function API instead.",
    },
    glide: {
      h: "The voucher table (the truth)",
      t: "Glide Big Table — 6,639 rows",
      c: "glide",
      i: "ti-database",
      f: "",
      d: "The single source of truth for every voucher: activated, redeemed, reserved, season dates, patient. The till never trusts its local notes over this — the notes only cover the propagation gap while Glide syncs.",
    },
  },

  views: {
    how: {
      orient: "h",
      zones: [
        { x: 20, y: 90, w: 250, h: 340, l: "Who calls in" },
        { x: 312, y: 110, w: 236, h: 300, l: "Cloudflare edge" },
        { x: 672, y: 110, w: 236, h: 300, l: "The per-voucher till" },
        { x: 1000, y: 70, w: 480, h: 360, l: "Glide" },
      ],
      nodes: {
        client_pharmacy: [40, 140],
        client_bewell: [40, 320],
        worker: [340, 150],
        kv: [340, 330],
        cashier: [700, 150],
        do_mem: [700, 330],
        glide_fn: [1030, 120],
        glide_rest: [1030, 300],
        glide: [1296, 210],
      },
      groups: [],
      edges: [
        ["client_pharmacy", "worker"],
        ["client_bewell", "worker"],
        ["worker", "kv"],
        ["worker", "cashier"],
        ["cashier", "do_mem"],
        ["cashier", "glide_fn"],
        ["cashier", "glide_rest"],
        ["glide_fn", "glide"],
        ["glide_rest", "glide"],
      ],
    },
    data: {
      orient: "h",
      zones: [
        { x: 480, y: 50, w: 540, h: 500, l: "Durable — the source of truth" },
        { x: 1050, y: 50, w: 380, h: 590, l: "Ephemeral — self-wiping edge memory" },
      ],
      nodes: {
        glide: [660, 90],
        kv: [1150, 90],
        do_mem: [1150, 360],
      },
      groups: [
        {
          id: "gcols",
          x: 520,
          y: 190,
          w: 460,
          h: 330,
          l: "What each voucher row holds",
          cc: "glide",
          cs: "Glide column",
          ci: "ti-columns-3",
          chips: [
            ["ucdcA — voucher code", 0, "The human-readable code, stored lowercase + trimmed. The WHERE key for the SQL lookup."],
            ["PRjtB — activated", 0, "True once the patient claims the voucher online."],
            ["YsmfI — redeemed", 0, "True once the jab is given. A terminal state."],
            ["rwt65 — redeemed at", 0, "UTC timestamp written on redemption."],
            ["Ng3Pu — redeeming pharmacy", 0, "The ODS code that spent it."],
            ["P5Ba6 / TACyQ — season window", 0, "Active-from / expires-after. The expiry gate reads these."],
            ["EbhPG — reserved", 0, "True while a booking holds the voucher."],
            ["8ewhF — reservation id", 0, "The booking's unique id; BeWell stores it to reschedule or release."],
            ["N0NHK — reservation ODS", 0, "The pharmacy the voucher is locked to — the ODS lock compares against this."],
            ["3Ut4G — reserved until", 0, "Auto-release deadline (appointment + buffer)."],
            ["s08CS / m7dYW / gwS5p — booking detail", 0, "Service, appointment time, appointment id."],
          ],
        },
        {
          id: "kvg",
          x: 1090,
          y: 190,
          w: 300,
          h: 120,
          l: "The guest list",
          cc: "store",
          cs: "KV entry",
          ci: "ti-key",
          chips: [
            ["one Bearer key per provider group", 0, "The worker checks each request's key against this in milliseconds. Revoke = delete the entry. No rotation UI by design."],
          ],
        },
        {
          id: "domemg",
          x: 1090,
          y: 460,
          w: 320,
          h: 160,
          l: "The till's temporary notes",
          cc: "store",
          cs: "local note",
          ci: "ti-note",
          chips: [
            ["is_spent — blocks a re-scan (~2ms)", 0, "Set the instant a voucher is redeemed, so a second scan is refused without waiting on Glide."],
            ["reservation — mirror of the lock", 0, "A local copy of the current hold, so a redeem moments after a reserve isn't fooled by Glide's sync lag."],
            ["alarm — auto-wipe / auto-release", 0, "One timer, two jobs: wipe is_spent after a redemption, or auto-release a no-show reservation."],
          ],
        },
      ],
      edges: [],
    },
    code: {
      orient: "h",
      zones: [{ x: 40, y: 40, w: 1400, h: 560, l: "flu-clinic/ (the repo)" }],
      nodes: {},
      groups: [
        {
          id: "gsrc",
          x: 90,
          y: 90,
          w: 380,
          h: 150,
          l: "The whole API — src/",
          cc: "gateway",
          cs: "source file",
          ci: "ti-file-code",
          chips: [
            ["worker.js — router + VoucherDO + Glide", 0, "The whole monolith: SECTION 0 config + sanitisation, 1 Glide helpers, 2 validators, 3 the Durable Object, 4 the edge router."],
          ],
        },
        {
          id: "gtest",
          x: 510,
          y: 90,
          w: 380,
          h: 190,
          l: "Proves the logic — test/",
          cc: "cashier",
          cs: "test file",
          ci: "ti-flask",
          chips: [
            ["worker.spec.js — 34 tests, Glide mocked", 0, "Runs the real worker + Durable Object in Cloudflare's runtime against a faithful in-memory Glide fake."],
            ["vitest.config.mjs", 0, "Wires the Cloudflare Workers test pool."],
          ],
        },
        {
          id: "gscripts",
          x: 930,
          y: 90,
          w: 470,
          h: 250,
          l: "Test data & live checks — scripts/",
          cc: "client",
          cs: "script",
          ci: "ti-terminal-2",
          chips: [
            ["generate-test-rows.mjs — 111-row CSVs", 0, "Builds a Glide-importable test set per --prefix (fc-e2e, fc-qa)."],
            ["e2e-full.mjs — 56 live scenarios", 0, "Drives the deployed API against real Glide; self-selects unused rows so it re-runs safely."],
            ["build-report.mjs — the HTML reference", 0, "Turns captured evidence into the behaviour report."],
            ["e2e.mjs — quick live smoke", 0, "A shorter end-to-end pass."],
            ["build-blueprint.mjs — this map", 0, "Regenerates architecture-blueprint.html from the live model."],
          ],
        },
        {
          id: "gconfig",
          x: 90,
          y: 300,
          w: 380,
          h: 170,
          l: "How it deploys",
          cc: "store",
          cs: "config",
          ci: "ti-settings",
          chips: [
            ["wrangler.jsonc — bindings + DO migration", 0, "KV AUTH_KEYS, DO VOUCHER_DO, AUTO_RELEASE_BUFFER_MINUTES, compatibility date."],
            ["package.json — scripts + wrangler", 0, "dev / test / deploy."],
          ],
        },
        {
          id: "gdata",
          x: 510,
          y: 330,
          w: 380,
          h: 230,
          l: "Test rows & evidence — test-data/",
          cc: "glide",
          cs: "artifact",
          ci: "ti-database",
          chips: [
            ["fc-e2e-test-rows.csv — our suite", 0, "111 rows already imported into Glide."],
            ["fc-qa-test-rows.csv — teammate's suite", 0, "An independent 111-row set to import."],
            ["api-behaviour-report.html", 0, "The 56-scenario verified reference."],
            ["e2e-results.json — captured evidence", 0, "Every request/response from the last live run."],
          ],
        },
        {
          id: "gdocs",
          x: 930,
          y: 400,
          w: 470,
          h: 120,
          l: "Read me",
          cc: "doc",
          cs: "document",
          ci: "ti-book",
          chips: [
            ["README.md", 0, "Architecture, the lifecycle, all 9 endpoints, the Glide column map, and how to run."],
          ],
        },
      ],
      edges: [],
    },
  },

  tops: {
    how: "A pharmacy or BeWell calls in → the Bouncer checks the key and routes by voucher code → that voucher's own till runs the checks one-at-a-time → Glide is read (SQL) and written (cheap PATCH, or Function-API clear).",
    data: "Glide is the durable source of truth. The edge keeps only tiny, self-wiping notes — nothing important ever lives only on Cloudflare.",
    code: "One Worker file holds the whole API; everything else is tests, test-data generators, live checks, config and docs.",
  },

  steps: [
    null,
    { nodes: ["client_pharmacy", "client_bewell"], groups: [], edges: [], cap: "1 — Someone calls in: a pharmacy scanning a code to redeem, or BeWell booking or cancelling a slot." },
    { nodes: ["worker"], groups: [], edges: [["client_pharmacy", "worker"], ["client_bewell", "worker"]], cap: "2 — The Bouncer (Edge Worker) is the only public door. It checks the request is a POST with a Bearer key." },
    { nodes: ["worker", "kv"], groups: [], edges: [["worker", "kv"]], cap: "3 — The key is checked against the guest list (KV) in milliseconds. No key, no entry." },
    { nodes: ["worker"], groups: [], edges: [], cap: "4 — The code is trimmed + lowercased, field names are normalised, and the path is matched to one of 9 routes." },
    { nodes: ["worker", "cashier"], groups: [], edges: [["worker", "cashier"]], cap: "5 — The request is handed to THIS voucher's own till (idFromName) — one till per code, so scans of the same code queue up instead of racing." },
    { nodes: ["cashier", "do_mem"], groups: [], edges: [["cashier", "do_mem"]], cap: "6 — The till checks its sticky notes first: already spent? already reserved? A double-scan dies here in ~2ms." },
    { nodes: ["cashier", "glide_fn", "glide"], groups: [], edges: [["cashier", "glide_fn"], ["glide_fn", "glide"]], cap: "7 — It reads the voucher from Glide by SQL (the Function API) to run the real checks: activated, redeemed, in-season, reserved." },
    { nodes: ["cashier", "glide_rest", "glide"], groups: [], edges: [["cashier", "glide_rest"], ["glide_rest", "glide"]], cap: "8 — On reserve or redeem it writes back through the cheap V2 REST API (a single fast PATCH)." },
    { nodes: ["cashier", "glide_fn", "glide"], groups: [], edges: [["cashier", "glide_fn"], ["glide_fn", "glide"]], cap: "9 — On release it CLEARS the reservation via the Function API — the only one that can empty a cell — and the alarm cleans up." },
  ],
};

const template = readFileSync(TEMPLATE, "utf8");
const html = template.replace("__MODEL_JSON__", JSON.stringify(MODEL));
writeFileSync("architecture-blueprint.html", html);

const nodeCount = Object.keys(MODEL.nodes).length;
console.log(
  `wrote architecture-blueprint.html — ${nodeCount} nodes, ${MODEL.tabs.length} views, ${MODEL.steps.length - 1} walkthrough steps`,
);

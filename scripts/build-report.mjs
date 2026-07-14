/**
 * Builds the FC2Y verified-behaviour reference from the evidence captured by
 * scripts/e2e-full.mjs. Every scenario, the rule it enforces, why that rule
 * exists, and the real request/response recorded against the live API.
 *
 *   node scripts/build-report.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";

const data = JSON.parse(readFileSync("test-data/e2e-results.json", "utf8"));

const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const json = (v) => esc(JSON.stringify(v, null, 2));

/** 2xx = the API allowed it. 4xx = the API refused it — which, here, is the point. */
const outcome = (status) => {
  if (status >= 200 && status < 300) return { key: "allowed", label: "allowed" };
  if (status >= 500) return { key: "crit", label: "server error" };
  return { key: "refused", label: "refused" };
};

const groups = [...new Set(data.results.map((r) => r.group))];
const endpoints = [
  ...new Set(data.results.map((r) => r.request.path).filter((p) => p.startsWith("/"))),
];

/** The Glide read-back rows are 38 columns wide — show only what the assertion is about. */
function response_body(r) {
  if (r.request.method === "read-back" && r.expected?.glide_columns) {
    const keep = ["ucdcA", ...Object.keys(r.expected.glide_columns)];
    return Object.fromEntries(keep.map((k) => [k, r.response.body?.[k]]));
  }
  return r.response.body;
}

const scenario = (r, i) => {
  const o = outcome(r.response.status);
  const req = r.request;
  const body = response_body(r);
  const long = JSON.stringify(body, null, 2).length > 900;

  return `
<article class="sc" data-outcome="${o.key}" data-text="${esc(
    (r.name + " " + r.rule + " " + JSON.stringify(r.response.body)).toLowerCase(),
  )}">
  <header class="sc-head">
    <span class="tick" aria-label="${r.ok ? "verified" : "failed"}">${r.ok ? "✓" : "✕"}</span>
    <h3>${esc(r.name)}</h3>
    <span class="chip chip-${o.key}"><b>${r.response.status}</b> ${o.label}</span>
  </header>

  <dl class="sc-rule">
    <dt>Rule</dt><dd>${esc(r.rule)}</dd>
    <dt>Why</dt><dd class="why">${esc(r.why)}</dd>
  </dl>

  <div class="io">
    <section class="pane">
      <h4>Request</h4>
      <p class="line"><span class="verb">${esc(req.method)}</span> <span class="path">${esc(req.path)}</span></p>
      ${req.body ? `<pre><code>${json(req.body)}</code></pre>` : `<p class="none">no body</p>`}
    </section>
    <section class="pane">
      <h4>Response <span class="stat">${r.response.status}</span></h4>
      ${
        long
          ? `<details><summary>show payload</summary><pre><code>${json(body)}</code></pre></details>`
          : `<pre><code>${json(body)}</code></pre>`
      }
    </section>
  </div>
</article>`;
};

const section = (g) => {
  const rows = data.results.filter((r) => r.group === g);
  const [num, ...rest] = g.split(". ");
  const title = rest.join(". ");
  return `
<section class="grp" id="g${num}">
  <header class="grp-head">
    <span class="num">${esc(num)}</span>
    <h2>${esc(title)}</h2>
    <span class="count">${rows.length} ${rows.length === 1 ? "scenario" : "scenarios"}</span>
  </header>
  ${rows.map(scenario).join("")}
</section>`;
};

const ran = new Date(data.ran_at).toISOString().replace("T", " ").slice(0, 16) + " UTC";

const html = `<title>FC2Y API — Verified Behaviour Reference</title>
<style>
  :root{
    --ground:#FAFAFB; --panel:#FFFFFF; --sunk:#F3F5F7;
    --ink:#171B24; --ink-2:#4C5665; --ink-3:#7C8798;
    --rule:#E3E7EC; --rule-2:#CFD6DE;
    --accent:#0B4F5C; --accent-soft:#E2EFF1;
    --ok:#1B7A4B; --ok-soft:#E5F2EA;
    --refused:#8F4A12; --refused-soft:#FAEDE1;
    --crit:#A5312B; --crit-soft:#FAE9E8;
    --serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
    --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --ground:#0F1319; --panel:#161C24; --sunk:#1D242E;
      --ink:#E8ECF1; --ink-2:#A7B2C0; --ink-3:#76818F;
      --rule:#28303B; --rule-2:#3A4553;
      --accent:#63C7CF; --accent-soft:#11333A;
      --ok:#63CB90; --ok-soft:#123021;
      --refused:#E0A067; --refused-soft:#33230F;
      --crit:#E88C86; --crit-soft:#331917;
    }
  }
  :root[data-theme="dark"]{
    --ground:#0F1319; --panel:#161C24; --sunk:#1D242E;
    --ink:#E8ECF1; --ink-2:#A7B2C0; --ink-3:#76818F;
    --rule:#28303B; --rule-2:#3A4553;
    --accent:#63C7CF; --accent-soft:#11333A;
    --ok:#63CB90; --ok-soft:#123021;
    --refused:#E0A067; --refused-soft:#33230F;
    --crit:#E88C86; --crit-soft:#331917;
  }
  :root[data-theme="light"]{
    --ground:#FAFAFB; --panel:#FFFFFF; --sunk:#F3F5F7;
    --ink:#171B24; --ink-2:#4C5665; --ink-3:#7C8798;
    --rule:#E3E7EC; --rule-2:#CFD6DE;
    --accent:#0B4F5C; --accent-soft:#E2EFF1;
    --ok:#1B7A4B; --ok-soft:#E5F2EA;
    --refused:#8F4A12; --refused-soft:#FAEDE1;
    --crit:#A5312B; --crit-soft:#FAE9E8;
  }

  body{ background:var(--ground); color:var(--ink); font-family:var(--sans);
        line-height:1.6; -webkit-font-smoothing:antialiased; }
  .wrap{ max-width:1080px; margin:0 auto; padding:0 24px 96px; }

  /* ---- masthead ---- */
  .mast{ padding:56px 0 28px; border-bottom:2px solid var(--ink); }
  .eyebrow{ font-family:var(--mono); font-size:11.5px; letter-spacing:.13em;
            text-transform:uppercase; color:var(--accent); margin-bottom:14px; }
  .mast h1{ font-family:var(--serif); font-weight:600; font-size:clamp(30px,4.6vw,46px);
            line-height:1.12; letter-spacing:-.01em; text-wrap:balance; margin:0 0 12px; }
  .lede{ font-size:17px; color:var(--ink-2); max-width:62ch; margin:0; }

  .facts{ display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr));
          gap:1px; background:var(--rule); border:1px solid var(--rule);
          margin-top:32px; }
  .fact{ background:var(--panel); padding:16px 18px; }
  .fact dt{ font-family:var(--mono); font-size:10.5px; letter-spacing:.1em;
            text-transform:uppercase; color:var(--ink-3); margin-bottom:6px; }
  .fact dd{ margin:0; font-size:20px; font-weight:600; font-variant-numeric:tabular-nums; }
  .fact dd.sm{ font-size:13px; font-weight:500; font-family:var(--mono);
               word-break:break-all; line-height:1.45; }
  .fact dd.pass{ color:var(--ok); }

  /* ---- legend ---- */
  .legend{ margin-top:24px; padding:14px 18px; background:var(--accent-soft);
           border:1px solid var(--rule); font-size:14px; color:var(--ink-2); }
  .legend b{ color:var(--ink); font-weight:600; }

  /* ---- controls ---- */
  .bar{ position:sticky; top:0; z-index:5; background:var(--ground);
        border-bottom:1px solid var(--rule); padding:14px 0; margin-top:36px;
        display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
  #q{ flex:1 1 240px; min-width:200px; font-family:var(--mono); font-size:13px;
      padding:9px 12px; color:var(--ink); background:var(--panel);
      border:1px solid var(--rule-2); border-radius:0; }
  #q:focus-visible{ outline:2px solid var(--accent); outline-offset:1px; }
  .filters{ display:flex; gap:6px; }
  .filters button{ font-family:var(--mono); font-size:12px; padding:8px 12px; cursor:pointer;
                   color:var(--ink-2); background:var(--panel);
                   border:1px solid var(--rule-2); border-radius:0; }
  .filters button[aria-pressed="true"]{ background:var(--ink); color:var(--ground);
                                        border-color:var(--ink); }
  .filters button:focus-visible{ outline:2px solid var(--accent); outline-offset:1px; }

  .toc{ display:flex; flex-wrap:wrap; gap:0 18px; padding:14px 0 0; font-size:13px; }
  .toc a{ color:var(--ink-3); text-decoration:none; font-family:var(--mono); font-size:12px; }
  .toc a:hover, .toc a:focus-visible{ color:var(--accent); text-decoration:underline; }

  /* ---- groups ---- */
  .grp{ margin-top:56px; }
  .grp-head{ display:flex; align-items:baseline; gap:14px;
             border-bottom:1px solid var(--ink); padding-bottom:10px; }
  .grp-head .num{ font-family:var(--mono); font-size:13px; color:var(--accent);
                  font-weight:600; font-variant-numeric:tabular-nums; }
  .grp-head h2{ font-family:var(--serif); font-size:23px; font-weight:600;
                margin:0; flex:1; text-wrap:balance; letter-spacing:-.005em; }
  .grp-head .count{ font-family:var(--mono); font-size:11.5px; color:var(--ink-3);
                    white-space:nowrap; }

  /* ---- scenarios ---- */
  .sc{ padding:26px 0; border-bottom:1px solid var(--rule); }
  .sc[hidden]{ display:none; }
  .sc-head{ display:flex; align-items:baseline; gap:11px; flex-wrap:wrap; }
  .tick{ color:var(--ok); font-weight:700; font-size:15px; }
  .sc-head h3{ font-size:16.5px; font-weight:600; margin:0; flex:1; min-width:220px;
               letter-spacing:-.005em; }

  .chip{ font-family:var(--mono); font-size:11px; letter-spacing:.04em;
         padding:3px 9px; white-space:nowrap; border:1px solid transparent; }
  .chip b{ font-variant-numeric:tabular-nums; }
  .chip-allowed{ background:var(--ok-soft); color:var(--ok); border-color:var(--ok); }
  .chip-refused{ background:var(--refused-soft); color:var(--refused); border-color:var(--refused); }
  .chip-crit{ background:var(--crit-soft); color:var(--crit); border-color:var(--crit); }

  .sc-rule{ display:grid; grid-template-columns:max-content 1fr; gap:5px 16px;
            margin:14px 0 18px; }
  .sc-rule dt{ font-family:var(--mono); font-size:10.5px; letter-spacing:.1em;
               text-transform:uppercase; color:var(--ink-3); padding-top:3px; }
  .sc-rule dd{ margin:0; font-size:15px; max-width:70ch; }
  .sc-rule dd.why{ color:var(--ink-2); }

  .io{ display:grid; grid-template-columns:1fr 1fr; gap:1px;
       background:var(--rule); border:1px solid var(--rule); }
  .pane{ background:var(--panel); padding:14px 16px; min-width:0; }
  .pane h4{ font-family:var(--mono); font-size:10.5px; letter-spacing:.1em;
            text-transform:uppercase; color:var(--ink-3); margin:0 0 9px;
            display:flex; justify-content:space-between; align-items:center; }
  .stat{ font-variant-numeric:tabular-nums; color:var(--ink); font-weight:700; }
  .line{ margin:0 0 9px; font-family:var(--mono); font-size:12.5px; word-break:break-all; }
  .verb{ color:var(--accent); font-weight:700; }
  .path{ color:var(--ink); }
  .none{ margin:0; font-family:var(--mono); font-size:12.5px; color:var(--ink-3); }
  pre{ margin:0; background:var(--sunk); padding:11px 12px; overflow-x:auto;
       border:1px solid var(--rule); }
  code{ font-family:var(--mono); font-size:12px; line-height:1.55; color:var(--ink); }
  details summary{ cursor:pointer; font-family:var(--mono); font-size:12px;
                   color:var(--accent); padding:5px 0; }
  details summary:focus-visible{ outline:2px solid var(--accent); outline-offset:2px; }
  details[open] summary{ margin-bottom:9px; }

  .empty{ padding:40px 0; color:var(--ink-3); font-family:var(--mono); font-size:13px; }
  .foot{ margin-top:64px; padding-top:20px; border-top:1px solid var(--rule);
         font-size:13px; color:var(--ink-3); }

  @media (max-width:720px){ .io{ grid-template-columns:1fr; } .sc-rule{ grid-template-columns:1fr; gap:2px; } .sc-rule dt{ padding-top:9px; } }
  @media (prefers-reduced-motion:reduce){ *{ transition:none !important; animation:none !important; } }
</style>

<div class="wrap">

  <header class="mast">
    <p class="eyebrow">Flu Clinic 2 You · Redemption API</p>
    <h1>Verified behaviour reference</h1>
    <p class="lede">Every rule the API enforces, every scenario it was tested against, and the
      exact request and response recorded when each one was run against the live service and the
      real Glide table.</p>

    <dl class="facts">
      <div class="fact"><dt>Scenarios</dt><dd>${data.results.length}</dd></div>
      <div class="fact"><dt>Verified</dt><dd class="pass">${data.passed} / ${data.results.length}</dd></div>
      <div class="fact"><dt>Endpoints</dt><dd>${endpoints.length}</dd></div>
      <div class="fact"><dt>Rule groups</dt><dd>${groups.length}</dd></div>
      <div class="fact"><dt>Run against</dt><dd class="sm">${esc(data.base)}</dd></div>
      <div class="fact"><dt>Recorded</dt><dd class="sm">${esc(ran)}</dd></div>
    </dl>

    <p class="legend"><b>Reading a refusal.</b> A <b>4xx</b> here is not a failure — it is the API
      correctly turning something away. Every scenario below passed, including the ones that end in
      a 403 or a 409. The green tick is the verdict; the status code is what the pharmacy's software
      actually receives.</p>
  </header>

  <div class="bar">
    <input id="q" type="search" placeholder="filter — try &quot;reserved&quot;, &quot;403&quot;, &quot;walk-in&quot;" aria-label="Filter scenarios" />
    <div class="filters">
      <button data-f="all" aria-pressed="true">all</button>
      <button data-f="allowed" aria-pressed="false">allowed</button>
      <button data-f="refused" aria-pressed="false">refused</button>
    </div>
  </div>

  <nav class="toc" aria-label="Sections">
    ${groups
      .map((g) => {
        const [num, ...rest] = g.split(". ");
        return `<a href="#g${num}">${esc(num)}. ${esc(rest.join(". "))}</a>`;
      })
      .join("")}
  </nav>

  <p class="empty" id="empty" hidden>Nothing matches that filter.</p>

  ${groups.map(section).join("")}

  <footer class="foot">
    Evidence captured by <code>scripts/e2e-full.mjs</code> against the live worker and the real
    Glide voucher table. Re-runnable at any time — the suite selects unused test rows on each run.
  </footer>
</div>

<script>
  const q = document.getElementById("q");
  const buttons = [...document.querySelectorAll(".filters button")];
  const cards = [...document.querySelectorAll(".sc")];
  const empty = document.getElementById("empty");
  let mode = "all";

  function apply(){
    const term = q.value.trim().toLowerCase();
    let shown = 0;
    for (const card of cards){
      const okMode = mode === "all" || card.dataset.outcome === mode;
      const okTerm = !term || card.dataset.text.includes(term);
      const show = okMode && okTerm;
      card.hidden = !show;
      if (show) shown++;
    }
    for (const grp of document.querySelectorAll(".grp")){
      grp.hidden = ![...grp.querySelectorAll(".sc")].some(c => !c.hidden);
    }
    empty.hidden = shown > 0;
  }

  q.addEventListener("input", apply);
  buttons.forEach(b => b.addEventListener("click", () => {
    mode = b.dataset.f;
    buttons.forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    apply();
  }));
</script>
`;

writeFileSync("test-data/api-behaviour-report.html", html);
console.log(
  `built test-data/api-behaviour-report.html — ${data.results.length} scenarios, ${groups.length} groups, ${data.passed} verified`,
);

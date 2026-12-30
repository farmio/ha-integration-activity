"use strict";
const $ = (s) => document.querySelector(s);
const nf = new Intl.NumberFormat("en-US");
const compact = (n) =>
  n >= 1e6 ? nf.format(Math.round(n / 1e4) / 100) + "M"
  : n >= 1e4 ? nf.format(Math.round(n / 100) / 10) + "K" : nf.format(n);
const PAGE = 100;
const CORE = "https://github.com/home-assistant/core";
const TYPES = {
  device: "Device", hub: "Hub", service: "Service", system: "System", entity: "Entity",
  helper: "Helper", hardware: "Hardware", "": "not specified",
};

/** Build a DOM element; text always ends up in text nodes, never as HTML. */
function h(tag, props = {}, ...children) {
  const svg = ["svg", "path", "line", "rect", "text", "g"].includes(tag);
  const el = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined));
  return el;
}

let ALL, META; // all releases and integrations as in data.json
let stepOf; // index in ALL -> index in R
let R, I, C, X, nR, nI, breadth; // releases, integrations, commits, changes
const state = { from: 0, to: 0, metric: "commits", max: 3, type: "*", tests: false, patches: false, q: "", sort: "metric", dir: -1, open: "" };
let limit = PAGE;
const tip = $("#tip"); // keep a reference: it moves between <body> and <dialog>
let agg;

/* ---------- Aggregation ---------- */

const isMonthly = (r) => r.tag.endsWith(".0");
const isPatch = (r) => /^\d+\.\d+\.[1-9]\d*$/.test(r.tag); // the rest is a beta or dev
/** Index of the latest actual release; a beta and dev may follow. */
const latest = () => R.findLastIndex((r) => isMonthly(r) || isPatch(r));

/** Choose which releases are steps: monthly only, or every patch release as well. */
function setReleases(patches) {
  state.patches = patches;
  R = patches ? ALL : ALL.filter((r) => !isPatch(r));
  nR = R.length;
  // Without patch releases, their changes belong to the monthly release they patch:
  // the step 2026.12 then stands for 2026.12.0 and all of 2026.12.x.
  stepOf = new Uint16Array(ALL.length);
  for (let a = 0, i = -1; a < ALL.length; a++) stepOf[a] = R[i + 1] === ALL[a] ? ++i : i;
  I = META.map((x) => ({ ...x, first: stepOf[x.first], last: stepOf[x.last] }));
  for (const id of ["#from", "#to"]) $(id).replaceChildren(...R.map((r, i) => h("option", { value: i }, r.name)).reverse());
  for (const el of [$("#r-from"), $("#r-to")]) { el.min = 0; el.max = nR - 1; }
}

/** Toggle patch releases and keep the selected range (widened to whole months if needed). */
function togglePatches(patches) {
  // The range so far, as indices in ALL: a monthly step ends with its last patch release
  const from = stepOf.lastIndexOf(state.from), to = stepOf.lastIndexOf(state.to);
  setReleases(patches);
  state.to = Math.max(1, stepOf[to]); // a range inside the very first month has no step before it
  // A start in the middle of a month moves back to the end of the month before
  const monthEnd = stepOf[from + 1] !== stepOf[from];
  state.from = Math.max(0, Math.min(state.to - 1, stepOf[from] - !monthEnd));
  update({});
}

/** Start index for "the last n months"; n = 1 is the latest single release. */
function presetFrom(n) {
  if (n === "all") return 0;
  if (n === "1") return latest() - 1;
  if (n === "dev") return latest();
  const months = R.filter(isMonthly);
  return R.indexOf(months[Math.max(0, months.length - 1 - n)]);
}

const presetTo = (n) => (n === "dev" ? nR - 1 : latest());

// Release index i stands for the changes between release i-1 and i.
// The range from..to therefore covers the indices from+1 … to.
function aggregate() {
  const q = state.q.trim().toLowerCase();
  const inScope = I.map((x) =>
    (state.type === "*" || x.type === state.type) &&
    (!q || x.domain.includes(q) || x.name.toLowerCase().includes(q)));
  const a = {
    commits: new Uint32Array(nI), add: new Uint32Array(nI), del: new Uint32Array(nI),
    series: new Float64Array(nI * nR), seen: new Uint8Array(nI * nR), lastRel: new Int16Array(nI).fill(-1), activeRel: new Uint16Array(nI),
    total: { commits: new Uint32Array(nR), add: new Uint32Array(nR), del: new Uint32Array(nR) },
  };
  let counted = -1;
  for (let p = 0; p < X.length; p += 7) {
    const c = X[p], i = X[p + 1];
    if (!inScope[i] || !visible(p)) continue;
    const rel = stepOf[C[c][0]];
    const add = X[p + 2] + (state.tests ? X[p + 4] : 0);
    const del = X[p + 3] + (state.tests ? X[p + 5] : 0);
    if (counted !== c) { a.total.commits[rel]++; counted = c; } // count each commit only once
    a.total.add[rel] += add;
    a.total.del[rel] += del;
    if (rel <= state.from || rel > state.to) continue;
    a.commits[i]++;
    a.add[i] += add;
    a.del[i] += del;
    a.series[i * nR + rel] += state.metric === "commits" ? 1 : add + del;
    if (rel > a.lastRel[i]) a.lastRel[i] = rel;

    if (!a.seen[i * nR + rel]) { a.seen[i * nR + rel] = 1; a.activeRel[i]++; }
  }
  a.rows = [];
  for (let i = 0; i < nI; i++)
    if (inScope[i] && I[i].first <= state.to && I[i].last >= state.from) a.rows.push(i);
  return a;
}

function visible(p) {
  return (state.tests || X[p + 6] & 1) && (!state.max || breadth[X[p]] <= state.max);
}

const isNew = (x) => x.first > state.from;
const isGone = (x) => x.last < state.to;

/* ---------- Charts ---------- */

const GUTTER = 62;

function niceMax(v) {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v / 4));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * pow * 4 >= v && Number.isInteger(m * pow)) return m * pow * 4;
  return 40 * pow;
}

/** Columns for the release steps lo+1 … hi. Ticks (= releases) sit between the columns. */
function columns(el, { lo, hi, value, on, info, height = 170 }) {
  const width = el.clientWidth;
  if (!width) return;
  const n = hi - lo, plot = width - GUTTER - 10, step = plot / n, base = height - 22, top = 8;
  let max = 0;
  for (let i = lo + 1; i <= hi; i++) max = Math.max(max, value(i));
  max = niceMax(max);
  const x = (i) => GUTTER + (i - lo) * step;
  const svg = h("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "group" });
  for (let t = 0; t <= 4; t++) {
    const y = base - ((base - top) * t) / 4;
    svg.append(h("line", { x1: GUTTER, x2: width - 10, y1: y, y2: y, class: t ? "grid" : "axis" }),
      h("text", { x: GUTTER - 8, y: y + 4, "text-anchor": "end" }, compact((max * t) / 4)));
  }
  // Labels: every release if few, else the monthly ones, for long ranges the first of each year
  const months = R.slice(lo, hi + 1).filter(isMonthly).length;
  const byYear = months > 25;
  const byMonth = !byYear && n > 24;
  const every = Math.ceil(58 / step);
  for (let i = lo, lastX = -99; i <= hi; i++) {
    const year = R[i].name.slice(0, 4);
    const show = byYear ? i > 0 && R[i - 1].name.slice(0, 4) !== year : byMonth ? isMonthly(R[i]) : (i - lo) % every === 0;
    if (!show || x(i) - lastX < (byYear ? 38 : 54)) continue;
    lastX = x(i);
    svg.append(h("line", { x1: x(i), x2: x(i), y1: base, y2: base + 4, class: "axis" }),
      h("text", { x: x(i), y: base + 17, "text-anchor": "middle" }, byYear ? year : R[i].name));
  }
  const w = Math.min(24, step > 4 ? step - 2 : Math.max(1, step - 1));
  for (let i = lo + 1; i <= hi; i++) {
    const v = value(i), bh = ((base - top) * v) / max, bx = x(i - 1) + (step - w) / 2;
    if (v) {
      const r = Math.min(4, w / 2, bh);
      svg.append(h("path", { class: on(i) ? "bar" : "bar off",
        d: `M${bx},${base}v${r - bh}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}v${bh - r}z` }));
    }
    const [strong, rest] = info(i);
    svg.append(h("rect", { class: "hit", x: x(i - 1), y: top, width: step, height: base - top, tabindex: n > 24 ? -1 : 0,
      role: "img", "aria-label": `${R[i - 1].name} to ${R[i].name}: ${strong}, ${rest}`,
      onpointermove: (e) => showTip(e.clientX, e.clientY, strong, `${R[i - 1].name} → ${R[i].name}\n${rest}`),
      onfocus: (e) => { const b = e.target.getBoundingClientRect(); showTip(b.right, b.top, strong, `${R[i - 1].name} → ${R[i].name}\n${rest}`); },
      onpointerleave: hideTip, onblur: hideTip }));
  }
  el.replaceChildren(svg);
}

function showTip(x, y, strong, rest) {
  // While the <dialog> is open, the tooltip has to live in its layer
  const host = $("#detail").open ? $("#detail") : document.body;
  if (tip.parentNode !== host) host.append(tip);
  tip.replaceChildren(h("strong", {}, strong), rest);
  tip.hidden = false;
  const b = tip.getBoundingClientRect();
  tip.style.left = Math.min(x + 14, innerWidth - b.width - 8) + "px";
  tip.style.top = Math.max(8, Math.min(y + 14, innerHeight - b.height - 8)) + "px";
}
function hideTip() { tip.hidden = true; }

function spark(i) {
  const n = state.to - state.from, step = 150 / n, w = Math.max(1, Math.min(12, step - 1));
  let max = 0, d = "";
  for (let k = 1; k <= n; k++) max = Math.max(max, agg.series[i * nR + state.from + k]);
  for (let k = 1; k <= n; k++) {
    const v = agg.series[i * nR + state.from + k];
    if (v) { const bh = Math.max(1.5, (22 * v) / max); d += `M${((k - 1) * step).toFixed(1)},24v${-bh.toFixed(1)}h${w.toFixed(1)}v${bh.toFixed(1)}z`; }
  }
  return h("svg", { class: "spark", viewBox: "0 0 150 24", "aria-hidden": "true" }, h("path", { d }));
}

/* ---------- Views ---------- */

// "multi" columns say nothing about a single release and are only shown for longer ranges
const COLS = [
  { id: "name", label: "Integration", left: true, get: (i) => I[i].name.toLowerCase() },
  { id: "spark", label: "Trend", left: true, multi: true },
  { id: "commits", label: "Commits", get: (i) => agg.commits[i] },
  { id: "add", label: "+ LOC", get: (i) => agg.add[i] },
  { id: "del", label: "− LOC", get: (i) => agg.del[i] },
  { id: "loc", label: "Total LOC", get: (i) => agg.add[i] + agg.del[i] },
  { id: "active", label: "Active releases", multi: true, get: (i) => agg.activeRel[i], title: "How many releases in the range contain changes?" },
  { id: "last", label: "Last changed", multi: true, get: (i) => agg.lastRel[i], title: "Latest release in the range with changes" },
];

function render() {
  hideTip(); // may belong to a column that is about to be replaced
  agg = aggregate();
  const { from, to } = state;
  const span = `${R[from].name} → ${R[to].name}`;
  syncControls();
  drawOverview();

  const sum = (arr) => { let s = 0; for (let i = from + 1; i <= to; i++) s += arr[i]; return s; };
  const active = agg.rows.filter((i) => agg.commits[i]).length;
  const kpi = (label, value, note) => h("div", {}, h("span", { class: "muted" }, label), h("strong", {}, value), h("span", { class: "muted" }, note));
  $("#kpis").replaceChildren(
    kpi("Integrations with changes", nf.format(active), `of ${nf.format(agg.rows.length)} in range`),
    kpi("Commits", nf.format(sum(agg.total.commits)), `Ø ${nf.format(Math.round(sum(agg.total.commits) / (to - from)))} per release`),
    kpi("Lines changed", compact(sum(agg.total.add) + sum(agg.total.del)), `+${compact(sum(agg.total.add))} / −${compact(sum(agg.total.del))}`),
    kpi("New integrations", nf.format(agg.rows.filter((i) => isNew(I[i])).length), `${nf.format(agg.rows.filter((i) => isGone(I[i])).length)} removed`),
  );

  $("#overview-title").textContent = `${state.metric === "commits" ? "Commits" : "Lines changed"} per release`;
  $("#overview-table").replaceChildren(h("table", {},
    h("thead", {}, h("tr", {}, h("th", { class: "l" }, "Release"), h("th", {}, "Commits"), h("th", {}, "+ LOC"), h("th", {}, "− LOC"))),
    h("tbody", {}, Array.from({ length: to - from }, (_, k) => to - k).map((i) => h("tr", {},
      h("td", { class: "l" }, R[i].name), ...["commits", "add", "del"].map((k) => h("td", {}, nf.format(agg.total[k][i]))))))));
  $("#table-title").textContent = `Integrations, ${span}`;
  drawTable();
  if (state.open) drawDetail();
  saveHash();
}

function drawOverview() {
  const t = agg.total;
  columns($("#overview"), {
    lo: 0, hi: nR - 1,
    value: (i) => (state.metric === "commits" ? t.commits[i] : t.add[i] + t.del[i]),
    on: (i) => i > state.from && i <= state.to,
    info: (i) => tipText(t.commits[i], t.add[i], t.del[i]),
  });
  // Align the slider exactly with the plot area (thumbs are 20px wide)
  const plot = $("#overview").clientWidth - GUTTER - 10;
  const track = $("#slider .track"), fill = $("#slider .fill");
  track.style.left = GUTTER + "px"; track.style.width = plot + "px";
  fill.style.left = (state.from / (nR - 1)) * 100 + "%";
  fill.style.width = ((state.to - state.from) / (nR - 1)) * 100 + "%";
  for (const el of [$("#r-from"), $("#r-to")]) { el.style.left = GUTTER - 10 + "px"; el.style.width = plot + 20 + "px"; }
}

function tipText(commits, add, del) {
  const loc = `+${nf.format(add)} / −${nf.format(del)} lines`;
  return state.metric === "commits" ? [`${nf.format(commits)} Commits`, loc]
    : [`${nf.format(add + del)} lines changed`, `${loc}\n${nf.format(commits)} Commits`];
}

function drawTable() {
  const multi = state.to - state.from > 1;
  const cols = COLS.filter((c) => multi || !c.multi);
  // Falls back to the metric for "metric" itself and while the sorted column is hidden
  const sortId = cols.some((c) => c.id === state.sort) ? state.sort : state.metric;
  const { get } = cols.find((c) => c.id === sortId);
  const rows = agg.rows.slice().sort((a, b) => {
    const x = get(a), y = get(b);
    return (x < y ? -1 : x > y ? 1 : 0) * state.dir || agg.commits[b] - agg.commits[a] || (I[a].domain < I[b].domain ? -1 : 1);
  });
  $("#list thead").replaceChildren(h("tr", {}, h("th", {}, "#"), cols.map((c) => h("th",
    { class: c.left ? "l" : null, title: c.title, "aria-sort": c.id === sortId ? (state.dir < 0 ? "descending" : "ascending") : null },
    c.get ? h("button", { onclick: () => {
      state.dir = c.id === sortId ? -state.dir : c.id === "name" ? 1 : -1;
      state.sort = c.id; limit = PAGE; drawTable(); saveHash();
    } }, c.label + (c.id === sortId ? (state.dir < 0 ? " ↓" : " ↑") : "")) : c.label))));
  $("#list tbody").replaceChildren(...rows.slice(0, limit).map((i, k) => {
    const x = I[i];
    return h("tr", { onclick: () => openDetail(x.domain) },
      h("td", { class: "muted" }, k + 1),
      h("td", { class: "l name" }, h("button", {}, x.name), h("span", { class: "dom" }, x.domain),
        isNew(x) ? h("span", { class: "chip" }, `new in ${R[x.first].name}`) : null,
        isGone(x) ? h("span", { class: "chip" }, `removed in ${R[x.last + 1].name}`) : null),
      multi ? h("td", { class: "l" }, spark(i)) : null,
      h("td", {}, nf.format(agg.commits[i])),
      h("td", {}, nf.format(agg.add[i])),
      h("td", {}, nf.format(agg.del[i])),
      h("td", {}, nf.format(agg.add[i] + agg.del[i])),
      multi ? h("td", {}, `${agg.activeRel[i]} / ${state.to - state.from}`) : null,
      multi ? h("td", {}, agg.lastRel[i] < 0 ? "–" : R[agg.lastRel[i]].name) : null);
  }));
  if (!rows.length) $("#list tbody").append(h("tr", {}, h("td", { class: "l", colspan: cols.length + 1 }, "No integration matches these filters.")));
  $("#more").hidden = rows.length <= limit;
  $("#more").textContent = `Show ${Math.min(PAGE, rows.length - limit)} more of ${nf.format(rows.length - limit)} remaining`;
}

let commitLimit = 50;
function openDetail(domain) {
  state.open = domain; commitLimit = 50;
  if (!$("#detail").open) $("#detail").showModal();
  drawDetail(); $("#detail").scrollTop = 0; saveHash();
}

function drawDetail() {
  const id = I.findIndex((x) => x.domain === state.open), x = I[id], { from, to } = state;
  const commits = new Uint32Array(nR), add = new Uint32Array(nR), del = new Uint32Array(nR);
  const list = [], authors = new Map();
  for (let p = 0; p < X.length; p += 7) {
    const c = C[X[p]];
    const rel = stepOf[c[0]];
    if (X[p + 1] !== id || rel <= from || rel > to || !visible(p)) continue;
    const a = X[p + 2] + (state.tests ? X[p + 4] : 0), d = X[p + 3] + (state.tests ? X[p + 5] : 0);
    commits[rel]++; add[rel] += a; del[rel] += d;
    list.push([c, a, d]);
    authors.set(c[2], (authors.get(c[2]) || 0) + 1);
  }
  list.sort((a, b) => b[0][0] - a[0][0]); // within a release already newest first
  const top = [...authors].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const c1 = h("div", { class: "chart" }), c2 = h("div", { class: "chart" });
  const link = (href, text) => h("a", { href, target: "_blank", rel: "noopener" }, text);
  const quality = { legacy: "Legacy", internal: "internal" }[x.quality] || x.quality;
  $("#detail").replaceChildren(
    h("div", { class: "dhead" },
      h("div", {}, h("h2", { id: "detail-title" }, x.name),
        h("div", { class: "muted" }, [x.domain, `Type: ${TYPES[x.type] ?? x.type}`, quality && `Quality Scale: ${quality}`,
          x.first ? `since ${R[x.first].name}` : `since ${R[0].name} or earlier`,
          x.last < nR - 1 && `removed in ${R[x.last + 1].name}`].filter(Boolean).join(" · ")),
        h("div", {}, link(`https://www.home-assistant.io/integrations/${x.domain}`, "Documentation"), " · ",
          link(`${CORE}/tree/${R[x.last].tag}/homeassistant/components/${x.domain}`, "Source code"))),
      h("button", { onclick: () => $("#detail").close() }, "Close")),
    h("h3", {}, `Commits per release, ${R[from].name} → ${R[to].name}`), c1,
    h("h3", {}, "Lines changed per release"), c2,
    h("h3", {}, "Top authors"),
    h("div", {}, top.length ? top.flatMap(([n, k], i) => [i ? ", " : "", `${n} (${k})`]).concat(authors.size > 5 ? ` and ${authors.size - 5} more` : "") : "–"),
    h("h3", {}, `${nf.format(list.length)} Commits`),
    h("table", { class: "commit" }, h("tbody", {}, list.slice(0, commitLimit).map(([c, a, d]) => h("tr", {},
      h("td", { class: "l n muted" }, ALL[c[0]].name),
      h("td", { class: "l" }, link(c[4] ? `${CORE}/pull/${c[4]}` : `${CORE}/commit/${c[1]}`, c[3]), h("div", { class: "muted" }, c[2])),
      h("td", { class: "n" }, `+${nf.format(a)} / −${nf.format(d)}`))))),
    list.length > commitLimit ? h("button", { style: "margin-top:12px", onclick: () => { commitLimit += 200; const y = $("#detail").scrollTop; drawDetail(); $("#detail").scrollTop = y; } }, "Show more commits") : "",
  );
  const opt = { lo: from, hi: to, on: () => true, height: 140 };
  columns(c1, { ...opt, value: (i) => commits[i], info: (i) => [`${nf.format(commits[i])} Commits`, `+${nf.format(add[i])} / −${nf.format(del[i])} lines`] });
  columns(c2, { ...opt, value: (i) => add[i] + del[i], info: (i) => [`${nf.format(add[i] + del[i])} lines changed`, `+${nf.format(add[i])} / −${nf.format(del[i])}\n${nf.format(commits[i])} Commits`] });
}

/* ---------- Controls ---------- */

let frame = 0;
function update(patch) {
  Object.assign(state, patch);
  limit = PAGE;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(render);
}

function syncControls() {
  const { from, to } = state;
  $("#from").value = $("#r-from").value = from;
  $("#to").value = $("#r-to").value = to;
  for (const o of $("#from").options) o.disabled = +o.value >= to;
  for (const o of $("#to").options) o.disabled = +o.value <= from;
  $("#r-from").setAttribute("aria-valuetext", R[from].name);
  $("#r-to").setAttribute("aria-valuetext", R[to].name);
  // At the far right the start thumb must be on top, otherwise it cannot be grabbed
  $("#r-from").style.zIndex = from > (nR - 1) / 2 ? 2 : 1;
  $("#r-to").style.zIndex = from > (nR - 1) / 2 ? 1 : 2;
  for (const b of $("#presets").children)
    b.setAttribute("aria-pressed", to === presetTo(b.dataset.n) && from === presetFrom(b.dataset.n));
  for (const b of $("#metric").children) b.setAttribute("aria-pressed", b.dataset.v === state.metric);
  $("#max").value = state.max; $("#type").value = state.type; $("#tests").checked = state.tests; $("#patches").checked = state.patches;
  if ($("#q").value !== state.q) $("#q").value = state.q;
}

// Debounced because browsers limit frequent replaceState calls (dragging the slider)
let hashTimer = 0;
function saveHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 300);
}

function writeHash() {
  const p = new URLSearchParams({ from: R[state.from].name, to: R[state.to].name });
  for (const [k, def] of [["metric", "commits"], ["max", 3], ["type", "*"], ["q", ""], ["sort", "metric"], ["dir", -1], ["open", ""]])
    if (state[k] !== def) p.set(k, state[k]);
  if (state.tests) p.set("tests", "1");
  if (state.patches) p.set("patches", "1");
  history.replaceState(null, "", "#" + p);
}

function loadHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  setReleases(p.get("patches") === "1");
  const rel = (k, def) => { const i = R.findIndex((r) => r.name === p.get(k)); return i < 0 ? def : i; };
  const pick = (k, allowed, def) => (allowed.includes(p.get(k)) ? p.get(k) : def);
  state.to = Math.max(1, rel("to", latest()));
  state.from = Math.min(state.to - 1, rel("from", presetFrom("1")));
  state.metric = pick("metric", ["commits", "loc"], "commits");
  state.max = +pick("max", ["0", "1", "3", "10"], "3");
  state.type = pick("type", Object.keys(TYPES), "*");
  state.tests = p.get("tests") === "1";
  state.q = p.get("q") || "";
  state.sort = pick("sort", COLS.filter((c) => c.get).map((c) => c.id), "metric");
  state.dir = p.get("dir") === "1" ? 1 : -1;
  state.open = I.some((x) => x.domain === p.get("open")) ? p.get("open") : "";
}

function applyHash() {
  clearTimeout(hashTimer);
  loadHash(); render();
  const d = $("#detail");
  if (state.open && !d.open) { d.showModal(); drawDetail(); }
  if (!state.open && d.open) d.close();
}

/** Turn the compact columns of data.json into C (one array per commit) and X (7 numbers per change). */
function unpack({ authors, commits, changes }) {
  let release = 0;
  C = commits.pr.map((pr, i) => {
    release += commits.release[i];
    return [release, commits.sha[i], authors[commits.author[i]], commits.subject[i], pr];
  });
  const { commit, integration, codeAdded, codeDeleted, testsAdded, testsDeleted, touched } = changes;
  X = new Int32Array(commit.length * 7);
  for (let i = 0, c = 0; i < commit.length; i++) {
    c += commit[i];
    X.set([c, integration[i], codeAdded[i], codeDeleted[i], testsAdded[i], testsDeleted[i], touched[i]], i * 7);
  }
}

/** Close a side panel by clicking next to it. */
function closeOnBackdrop(dialog) {
  dialog.addEventListener("click", (e) => { if (e.target === dialog && e.offsetX < 0) dialog.close(); });
}

async function init() {
  // Set up first, so that the info is available even while loading or if that fails
  $("#info-open").onclick = () => { $("#info").showModal(); $("#info").scrollTop = 0; };
  $("#info-close").onclick = () => $("#info").close();
  closeOnBackdrop($("#info"));
  closeOnBackdrop($("#detail"));

  let data;
  try {
    const res = await fetch("data.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    $("#stand").textContent = `Could not load data.json (${err.message}). Run update_data.py first and open the page through a local web server – see the README.`;
    return;
  }
  ALL = data.releases; META = data.integrations; unpack(data);
  nI = META.length;
  setReleases(false);
  breadth = new Uint16Array(C.length);
  for (let p = 0; p < X.length; p += 7) breadth[X[p]]++;

  const date = (d) => new Date(d).toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
  $("#stand").textContent = `home-assistant/core, releases ${ALL[0].name} to ${R[latest()].name}${latest() < nR - 1 ? `, ${ALL.at(-1).name} as of ${date(ALL.at(-1).date * 1000)}` : ""} · data from ${date(data.generated)}`;
  $("#type").append(h("option", { value: "*" }, "all"), ...Object.entries(TYPES).map(([v, t]) => h("option", { value: v }, t)));

  $("#from").onchange = (e) => update({ from: +e.target.value });
  $("#to").onchange = (e) => update({ to: +e.target.value });
  $("#r-from").oninput = (e) => update({ from: (e.target.value = Math.min(+e.target.value, state.to - 1), +e.target.value) });
  $("#r-to").oninput = (e) => update({ to: (e.target.value = Math.max(+e.target.value, state.from + 1), +e.target.value) });
  $("#presets").onclick = (e) => { const n = e.target.dataset.n; if (n) update({ to: presetTo(n), from: presetFrom(n) }); };
  $("#metric").onclick = (e) => { if (e.target.dataset.v) update({ metric: e.target.dataset.v, sort: "metric", dir: -1 }); };
  $("#max").onchange = (e) => update({ max: +e.target.value });
  $("#type").onchange = (e) => update({ type: e.target.value });
  $("#patches").onchange = (e) => togglePatches(e.target.checked);
  $("#tests").onchange = (e) => update({ tests: e.target.checked });
  $("#q").oninput = (e) => update({ q: e.target.value });
  $("#more").onclick = () => { limit += PAGE; drawTable(); };
  $("#detail").addEventListener("close", () => { hideTip(); document.body.append(tip); state.open = ""; saveHash(); });
  addEventListener("hashchange", applyHash);

  $("#presets [data-n=dev]").hidden = latest() === nR - 1;
  $("#app").hidden = false;
  applyHash();
  let width = innerWidth;
  addEventListener("resize", () => { if (innerWidth !== width) { width = innerWidth; drawOverview(); if (state.open) drawDetail(); } });
}
init();

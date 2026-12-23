/* Ferry web interface. Plain JavaScript, no build step. All text from the server is inserted
   with textContent (never innerHTML), so file and job names can't inject markup. */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const PHASE = { pending: "Starting", scanning: "Scanning", awaiting_confirmation: "Needs your OK", copying: "Copying",
  deleting: "Cleaning up", finishing: "Finishing", done: "Done", completed_with_errors: "Done with errors",
  failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted" };
const PHASE_CLASS = { done: "ok", completed_with_errors: "warn", failed: "err", awaiting_confirmation: "warn",
  cancelled: "", interrupted: "warn" };
const FINAL = new Set(["done", "completed_with_errors", "failed", "cancelled", "interrupted"]);

const state = { csrf: null, runs: [], jobs: [], cfg: null, status: null, tab: "activity", expanded: new Set(),
  cards: new Map(), pollTimer: null, editingJob: null, fsTarget: null, tgTimer: null };

/* ------------------------------------------------------------ helpers */
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(e.dataset, v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(c));
  return e;
}

function bytes(n) {
  if (n == null) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0; n = Number(n);
  while (Math.abs(n) >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return i ? `${n.toFixed(1)} ${u[i]}` : `${Math.round(n)} B`;
}
function duration(s) {
  if (s == null) return "";
  s = Math.max(0, Math.round(s));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}
const num = n => Number(n || 0).toLocaleString();
const when = ts => ts ? new Date(ts * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "";
const list = s => (s || "").split(",").map(x => x.trim()).filter(Boolean);
const ids = s => (s || "").replace(/;/g, ",").split(",").map(x => x.trim()).filter(Boolean).map(Number);

function toast(msg, error = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (error ? " err" : "");
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, error ? 6000 : 3000);
}

/* In-page question dialog. ask({title, text, ok, danger, input}) resolves to true/false, or the typed text. */
function ask({ title, text = "", ok = "OK", danger = false, input = null }) {
  const dlg = $("#ask-dlg"), field = $("#ask-input"), yes = $("#ask-yes");
  $("#ask-title").textContent = title;
  $("#ask-text").textContent = text;
  yes.textContent = ok;
  yes.className = danger ? "primary danger" : "primary";
  field.hidden = input === null;
  field.value = input || "";
  return new Promise(resolve => {
    const finish = value => { dlg.close(); resolve(value); };
    $("#ask-form").onsubmit = e => { e.preventDefault(); finish(input === null ? true : field.value.trim()); };
    $("#ask-no").onclick = () => finish(input === null ? false : "");
    dlg.oncancel = () => resolve(input === null ? false : "");
    dlg.showModal();
    (input === null ? yes : field).focus();
  });
}

class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function api(method, path, body) {
  const opts = { method, headers: {}, credentials: "same-origin", cache: "no-store" };
  if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  if (method !== "GET" && state.csrf) opts.headers["X-Ferry-CSRF"] = state.csrf;
  const res = await fetch(path, opts);
  const type = res.headers.get("Content-Type") || "";
  const data = type.includes("json") ? await res.json() : await res.text();
  if (res.status === 401 && path.startsWith("/api/")) { showLogin(); throw new ApiError(401, "Please sign in again."); }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || res.statusText);
  return data;
}
async function act(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; }
  catch (e) { if (e.status !== 401) toast(e.message, true); return null; }
}

/* ------------------------------------------------------------- theme */
const THEMES = ["system", "light", "dark"];
const THEME_ICON = {     // 24x24 outline icons
  system: ["M12 3a9 9 0 1 0 0 18z", "circle:12,12,9"],
  light: ["circle:12,12,4", "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"],
  dark: ["M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"],
};
function icon(parts) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "18"); svg.setAttribute("height", "18");
  svg.setAttribute("aria-hidden", "true");
  for (const p of parts) {
    let e;
    if (p.startsWith("circle:")) {
      const [cx, cy, r] = p.slice(7).split(",");
      e = document.createElementNS(NS, "circle");
      e.setAttribute("cx", cx); e.setAttribute("cy", cy); e.setAttribute("r", r);
    } else { e = document.createElementNS(NS, "path"); e.setAttribute("d", p); }
    svg.append(e);
  }
  return svg;
}
function theme() { try { return localStorage.getItem("ferry-theme") || "system"; } catch { return "system"; } }
function setTheme(t) {
  try { localStorage.setItem("ferry-theme", t); } catch { /* private mode */ }
  applyTheme();
}
function applyTheme() {
  const t = theme();
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = t;
  const b = $("#theme-btn");
  b.replaceChildren(icon(THEME_ICON[t]));
  b.title = `Theme: ${t === "system" ? "match system" : t} (click to change)`;
  $("#s-theme").value = t;
}

/* ------------------------------------------------------------- login */
function showLogin(info) {
  stopPolling();
  $("#app").hidden = true;
  $("#login").hidden = false;
  if (info && info.password_set === false) $("#login-hint").hidden = false;
  setTimeout(() => $("#login-pass").focus(), 50);
}
async function showApp(me) {
  state.csrf = me.csrf;
  $("#login").hidden = true;
  $("#app").hidden = false;
  $("#machine-chip").textContent = me.machine || "";
  document.title = `Ferry · ${me.machine || ""}`;
  await loadConfig();
  selectTab(location.hash.slice(1) || "activity");
  poll();
}
$("#login-form").addEventListener("submit", async ev => {
  ev.preventDefault();
  $("#login-error").textContent = "";
  try {
    await api("POST", "/auth/login", { username: $("#login-user").value, password: $("#login-pass").value });
    $("#login-pass").value = "";
    const me = await api("GET", "/auth/me");
    await showApp(me);
  } catch (e) { $("#login-error").textContent = e.message; }
});
$("#logout-btn").addEventListener("click", async () => {
  await act(() => api("POST", "/auth/logout"));
  state.csrf = null;
  showLogin();
});

/* -------------------------------------------------------------- tabs */
function selectTab(name) {
  if (!["activity", "jobs", "history", "settings"].includes(name)) name = "activity";
  state.tab = name;
  for (const b of $$(".tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === name));
  for (const s of $$(".tab")) s.hidden = s.id !== `tab-${name}`;
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  if (name === "history") loadHistory();
  if (name === "settings") { loadConfig().then(fillSettings); loadAbout(); }
  if (name === "jobs") renderJobs();
}
for (const b of $$(".tabs button")) b.addEventListener("click", () => selectTab(b.dataset.tab));
window.addEventListener("hashchange", () => selectTab(location.hash.slice(1)));

/* ----------------------------------------------------------- polling */
function stopPolling() { clearTimeout(state.pollTimer); state.pollTimer = null; }
async function poll() {
  stopPolling();
  try {
    const [status, runs, jobs] = await Promise.all([api("GET", "/api/status"), api("GET", "/api/runs"), api("GET", "/api/jobs")]);
    state.status = status; state.runs = runs; state.jobs = jobs;
    $("#banner").hidden = true;
    renderSummary();
    renderRuns();
    if (state.tab === "jobs") renderJobs();
    if (state.tab === "settings") renderTelegramState();
  } catch (e) {
    if (e.status === 401) return;
    const b = $("#banner");
    b.textContent = `Can't reach Ferry on the server (${e.message}). Retrying…`;
    b.className = "banner err"; b.hidden = false;
  }
  const busy = state.runs.some(r => !FINAL.has(r.phase));
  state.pollTimer = setTimeout(poll, document.hidden ? 10000 : (busy || state.tab === "activity" ? 1000 : 3000));
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.csrf) poll(); });

function renderSummary() {
  const s = state.status;
  if (!s) return;
  const active = s.active.length;
  const parts = [`${active} running`, `${s.jobs} job${s.jobs === 1 ? "" : "s"}`,
    `Telegram ${s.telegram ? "on" : "off"}`, `live sync ${s.watching.length}`, `up ${duration(s.uptime)}`];
  $("#summary").textContent = parts.join(" · ");
  const tabBtn = $('.tabs button[data-tab="activity"]');
  tabBtn.textContent = active ? `Activity (${active})` : "Activity";
}

/* ---------------------------------------------------------- activity */
function progressMode(r) {
  if (r.phase === "pending" || r.phase === "scanning") return "busy";
  if (r.phase === "awaiting_confirmation") return "waiting";
  return "percent";
}

function runCard(r) {
  const card = el("article", { class: "card", dataset: { id: r.id } });
  card.append(
    el("div", { class: "card-head" }, el("span", { class: "card-title" }), el("span", { class: "badge state" }),
      el("span", { class: "spacer" }), el("span", { class: "muted small when" })),
    el("div", { class: "paths" }),
    el("div", { class: "progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" },
      el("div", { class: "fill" }), el("div", { class: "label" })),
    el("div", { class: "stats" }),
    el("div", { class: "card-actions" }),
    el("div", { class: "details", hidden: true }));
  return card;
}

function renderRuns() {
  const box = $("#runs");
  const runs = [...state.runs].sort((a, b) => (FINAL.has(a.phase) - FINAL.has(b.phase)) || (b.started || 0) - (a.started || 0));
  $("#runs-empty").hidden = runs.length > 0;
  const seen = new Set();
  runs.forEach((r, i) => {
    seen.add(r.id);
    let card = state.cards.get(r.id);
    if (!card) { card = runCard(r); state.cards.set(r.id, card); }
    if (box.children[i] !== card) box.insertBefore(card, box.children[i] || null);
    updateRunCard(card, r);
  });
  for (const [id, card] of state.cards) if (!seen.has(id)) { card.remove(); state.cards.delete(id); }
}

function updateRunCard(card, r) {
  const mode = progressMode(r);
  const final = FINAL.has(r.phase);
  $(".card-title", card).textContent = r.job_name + (r.dry_run ? " (dry run)" : "");
  let label = PHASE[r.phase] || r.phase;
  if (r.paused && !final) label = "Paused";
  else if (r.waiting_window && !final) label = "Waiting for time window";
  const badge = $(".state", card);
  badge.textContent = label;
  badge.className = "badge state " + (r.paused && !final ? "warn" : (PHASE_CLASS[r.phase] ?? "accent"));
  $(".when", card).textContent = when(r.started);
  const paths = $(".paths", card);
  paths.replaceChildren(el("b", { text: r.source }), " → ", el("b", { text: r.dest }), ` (${r.mode})`);

  const bar = $(".progress", card);
  bar.className = "progress " + mode + (r.phase === "done" ? " done" : r.phase === "failed" ? " failed" : "");
  const fill = $(".fill", bar), lbl = $(".label", bar);
  if (mode === "busy") {
    bar.removeAttribute("aria-valuenow");
    lbl.textContent = r.phase === "scanning" ? `Scanning… ${num(r.scanned)} found` : "Starting…";
  } else if (mode === "waiting") {
    bar.setAttribute("aria-valuenow", "0");
    lbl.textContent = "Waiting for your OK";
  } else {
    fill.style.width = `${Math.min(100, r.percent)}%`;
    bar.setAttribute("aria-valuenow", String(r.percent));
    lbl.textContent = `${r.percent.toFixed(1)}%`;
  }

  const stats = [];
  if (mode === "busy") stats.push(["Found", num(r.scanned)]);
  else {
    stats.push(["Files", `${num(r.done_files)} / ${num(r.total_files)}`]);
    stats.push(["Data", `${bytes(r.done_bytes)} / ${bytes(r.total_bytes)}`]);
    if (!final && mode === "percent" && !r.paused) stats.push(["Speed", `${bytes(r.speed)}/s`]);
  }
  stats.push(["Elapsed", duration(r.elapsed)]);
  if (r.eta != null && !final) stats.push(["Left", duration(r.eta)]);
  if (r.same_files) stats.push(["Unchanged", num(r.same_files)]);
  if (r.failed) stats.push(["Failed", num(r.failed)]);
  if (r.deleted) stats.push(["Removed", num(r.deleted)]);
  $(".stats", card).replaceChildren(...stats.map(([k, v]) => el("span", {}, `${k} `, el("b", { text: v }))));

  // Buttons are rebuilt only when the set of buttons changes, so a click is never lost to a refresh;
  // their handlers read the latest run data from card.run.
  card.run = r;
  const cur = () => card.run;
  const actions = [];
  if (!final) {
    if (r.phase === "awaiting_confirmation") actions.push(["primary small", "Review & confirm", () => openConfirm(cur())]);
    actions.push(r.paused ? ["small", "Resume", () => runAction(cur().id, "resume")]
                          : ["small", "Pause", () => runAction(cur().id, "pause")]);
    actions.push(["small danger-ghost", "Cancel", () => cancelRun(cur())]);
  }
  actions.push(["small", "Log", () => showLog(cur())]);
  if (r.failed) actions.push(["small", "Errors", () => showErrors(cur())]);
  actions.push(["small ghost", state.expanded.has(r.id) ? "Hide details" : "Details", () => toggleDetails(cur().id)]);
  const sig = actions.map(x => x[1]).join("|");
  if (card.actionsSig !== sig) {
    card.actionsSig = sig;
    $(".card-actions", card).replaceChildren(...actions.map(([cls, label, fn]) => el("button", { class: cls, onclick: fn }, label)));
  }

  const det = $(".details", card);
  det.hidden = !state.expanded.has(r.id);
  if (!det.hidden) {
    const parts = [el("div", { class: "muted small", text: `Run ${r.id}` })];
    if (r.current && r.current.length) {
      parts.push(el("div", { text: "Now copying:" }),
        el("ul", {}, r.current.slice(0, 8).map(c => el("li", { text: `${c.path} — ${c.size ? Math.round(100 * c.done / c.size) : 0}% of ${bytes(c.size)}` }))));
    }
    for (const w of r.warnings || []) parts.push(el("div", { class: "warn", text: `⚠ ${w.message}${w.count > 1 ? ` (×${w.count})` : ""}` }));
    if (r.error) parts.push(el("div", { class: "err", text: `Error: ${r.error}` }));
    if (r.bwlimit && !final) parts.push(el("div", { text: `Speed limit now: ${bytes(r.bwlimit)}/s` }));
    det.replaceChildren(...parts);
  }
}
function toggleDetails(id) {
  state.expanded.has(id) ? state.expanded.delete(id) : state.expanded.add(id);
  renderRuns();
}
async function runAction(id, action, body) {
  await act(() => api("POST", `/api/runs/${encodeURIComponent(id)}/${action}`, body));
  poll();
}
async function cancelRun(r) {
  if (await ask({ title: "Stop this copy?", text: `"${r.job_name}" stops now. Files already copied stay copied.`,
                  ok: "Stop copy", danger: true })) runAction(r.id, "cancel");
}
$("#pause-all-btn").addEventListener("click", async () => { await act(() => api("POST", "/api/pause_all"), "Paused all"); poll(); });
$("#resume-all-btn").addEventListener("click", async () => { await act(() => api("POST", "/api/resume_all"), "Resumed all"); poll(); });

function openConfirm(r) {
  const pc = r.pending_confirmation || {};
  $("#confirm-text").textContent = `"${r.job_name}" will delete ${num(pc.deletes)} and overwrite ${num(pc.overwrites)} file(s) in the destination.`;
  $("#confirm-sample").textContent = (pc.sample || []).join("\n") || "(no examples)";
  const dlg = $("#confirm-dlg");
  const done = choice => { dlg.close(); runAction(r.id, "confirm", { choice }); };
  $("#confirm-all").onclick = () => done("all");
  $("#confirm-skip").onclick = () => done("skip");
  $("#confirm-cancel").onclick = () => done("cancel");
  dlg.showModal();
}

async function showText(title, loader) {
  $("#text-title").textContent = title;
  $("#text-body").textContent = "Loading…";
  $("#text-dlg").showModal();
  try { $("#text-body").textContent = await loader(); }
  catch (e) { $("#text-body").textContent = e.message; }
}
function showLog(r) {
  showText(`Log — ${r.job_name}`, () => api("GET", `/api/runs/${encodeURIComponent(r.id)}/log?tail=3000`));
}
function showErrors(r) {
  showText(`Failed files — ${r.job_name}`, async () => {
    const f = await api("GET", `/api/runs/${encodeURIComponent(r.id)}/failures`);
    return f.length ? f.map(x => `${x.path}\n    ${x.error}`).join("\n") : "No failed files.";
  });
}

/* --------------------------------------------------------------- jobs */
function renderJobs() {
  const box = $("#jobs");
  $("#jobs-empty").hidden = state.jobs.length > 0;
  box.replaceChildren(...state.jobs.map(j => {
    const tags = [el("span", { class: "badge accent", text: j.mode })];
    if (j.schedule) tags.push(el("span", { class: "badge", text: `⏰ ${j.schedule}` }));
    if (j.watch) tags.push(el("span", { class: "badge", text: "👀 live sync" }));
    if (j.enabled === false) tags.push(el("span", { class: "badge warn", text: "disabled" }));
    return el("article", { class: "card" },
      el("div", { class: "card-head" }, el("span", { class: "card-title", text: j.name }), ...tags),
      el("div", { class: "paths" }, el("b", { text: j.source }), " → ", el("b", { text: j.dest })),
      el("div", { class: "card-actions" },
        el("button", { class: "primary small", onclick: () => runJob(j, false) }, "Run"),
        el("button", { class: "small", onclick: () => runJob(j, true) }, "Dry run"),
        el("button", { class: "small", onclick: () => openJob(j, "job") }, "Edit"),
        el("button", { class: "small", onclick: () => toggleJob(j) }, j.enabled === false ? "Enable" : "Disable"),
        el("button", { class: "small danger-ghost", onclick: () => deleteJob(j) }, "Delete")));
  }));
}
async function runJob(j, dry) {
  const r = await act(() => api("POST", `/api/jobs/${encodeURIComponent(j.id)}/run`, { dry_run: dry }), dry ? "Dry run started" : "Started");
  if (r) { selectTab("activity"); state.expanded.add(r.id); poll(); }
}
async function toggleJob(j) {
  await act(() => api("POST", "/api/jobs", { ...j, enabled: j.enabled === false }), j.enabled === false ? "Enabled" : "Disabled");
  poll();
}
async function deleteJob(j) {
  if (!await ask({ title: "Delete this job?", text: `The job "${j.name}" is removed. Your files are not touched.`,
                   ok: "Delete job", danger: true })) return;
  await act(() => api("DELETE", `/api/jobs/${encodeURIComponent(j.id)}`), "Job deleted");
  poll();
}

/* --------------------------------------------------------- job dialog */
function openJob(job, kind) {
  state.editingJob = job ? { ...job } : null;
  const j = job || {};
  const flt = j.filters || {}, meta = j.metadata || {};
  const defaults = (state.cfg && state.cfg.defaults) || {};
  $("#job-title").textContent = job ? `Edit job — ${j.name}` : (kind === "job" ? "New job" : "New copy");
  $("#j-name").value = j.name || "";
  $("#j-source").value = j.source || "";
  $("#j-dest").value = j.dest || "";
  $("#j-mode").value = j.mode || "copy";
  $("#j-delete").value = j.delete_mode || "archive";
  $("#j-overwrite").value = j.overwrite || "different";
  $("#j-verify").value = j.verify || "none";
  $("#j-threads").value = j.threads ?? defaults.threads ?? 8;
  $("#j-retries").value = j.retries ?? defaults.retries ?? 3;
  $("#j-bwlimit").value = j.bwlimit || "";
  $("#j-bwsched").value = (j.bw_schedule || []).map(x => `${x.window}=${x.limit}`).join("; ");
  $("#j-windows").value = (j.windows || []).join(", ");
  $("#j-schedule").value = j.schedule || "";
  $("#j-watch").checked = !!j.watch;
  $("#j-notify").checked = j.notify !== false;
  $("#j-include").value = (flt.include || []).join(", ");
  $("#j-exclude").value = (flt.exclude || []).join(", ");
  $("#j-exdirs").value = (flt.exclude_dirs || []).join(", ");
  $("#j-minsize").value = flt.min_size || "";
  $("#j-maxsize").value = flt.max_size || "";
  $("#j-maxage").value = flt.max_age || "";
  $("#j-m-times").checked = meta.timestamps !== false;
  $("#j-m-perms").checked = meta.permissions !== false;
  $("#j-m-acl").checked = meta.acl !== false;
  $("#j-m-owner").checked = !!meta.owner;
  $("#j-m-xattrs").checked = meta.xattrs !== false;
  $("#j-symlinks").value = meta.symlinks || "copy";
  $("#j-dry").checked = false;
  $("#job-error").textContent = "";
  $("#job-run").hidden = false;
  $("#job-save").textContent = job ? "Save changes" : "Save job";
  selectSub("speed");
  $("#job-dlg").showModal();
  setTimeout(() => (job ? $("#j-name") : $("#j-source")).focus(), 30);
}
function jobSpec() {
  const d = { ...(state.editingJob || {}) };
  delete d.dry_run;
  Object.assign(d, {
    name: $("#j-name").value.trim(), source: $("#j-source").value.trim(), dest: $("#j-dest").value.trim(),
    mode: $("#j-mode").value, delete_mode: $("#j-delete").value, overwrite: $("#j-overwrite").value,
    verify: $("#j-verify").value, threads: Number($("#j-threads").value) || null,
    retries: $("#j-retries").value === "" ? null : Number($("#j-retries").value),
    bwlimit: $("#j-bwlimit").value.trim() || null, windows: list($("#j-windows").value),
    schedule: $("#j-schedule").value.trim() || null, watch: $("#j-watch").checked, notify: $("#j-notify").checked,
  });
  d.bw_schedule = $("#j-bwsched").value.split(";").map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.lastIndexOf("=");
    return { window: x.slice(0, i).trim(), limit: x.slice(i + 1).trim() };
  });
  d.filters = { ...(d.filters || {}), include: list($("#j-include").value), exclude: list($("#j-exclude").value),
    exclude_dirs: list($("#j-exdirs").value), min_size: $("#j-minsize").value.trim() || null,
    max_size: $("#j-maxsize").value.trim() || null, max_age: $("#j-maxage").value.trim() || null };
  d.metadata = { timestamps: $("#j-m-times").checked, permissions: $("#j-m-perms").checked, acl: $("#j-m-acl").checked,
    owner: $("#j-m-owner").checked, xattrs: $("#j-m-xattrs").checked, symlinks: $("#j-symlinks").value };
  if (!d.name) delete d.name;
  return d;
}
async function submitJob(action) {
  const d = jobSpec();
  const err = $("#job-error");
  err.textContent = "";
  if (!d.source || !d.dest) { err.textContent = "Source and destination are required."; return; }
  if (action === "save" && !d.name) { err.textContent = "Give the job a name to save it."; return; }
  try {
    if (action === "save") {
      await api("POST", "/api/jobs", d);
      toast(state.editingJob ? "Job saved" : "Job created");
      $("#job-dlg").close();
      selectTab("jobs");
    } else {
      d.dry_run = $("#j-dry").checked;
      const r = await api("POST", "/api/run", { spec: d });
      $("#job-dlg").close();
      selectTab("activity");
      state.expanded.add(r.id);
      toast(d.dry_run ? "Dry run started" : "Copy started");
    }
    poll();
  } catch (e) { err.textContent = e.message; }
}
$("#job-run").addEventListener("click", () => submitJob("run"));
$("#job-save").addEventListener("click", () => submitJob("save"));
$("#new-copy-btn").addEventListener("click", () => openJob(null, "copy"));
$("#new-job-btn").addEventListener("click", () => openJob(null, "job"));
function selectSub(name) {
  for (const b of $$(".subtabs button")) b.setAttribute("aria-selected", String(b.dataset.sub === name));
  for (const s of $$(".subtab")) s.hidden = s.dataset.sub !== name;
}
for (const b of $$(".subtabs button")) b.addEventListener("click", () => selectSub(b.dataset.sub));
for (const b of $$("[data-close]")) b.addEventListener("click", () => b.closest("dialog").close());

/* ------------------------------------------------------ folder picker */
async function openFs(targetId) {
  state.fsTarget = targetId;
  $("#fs-error").textContent = "";
  $("#fs-dlg").showModal();
  const current = $(`#${targetId}`).value.trim();
  await loadFs(current && current.startsWith("/") ? current : "");
}
async function loadFs(path) {
  $("#fs-error").textContent = "";
  try {
    const q = new URLSearchParams({ path, hidden: $("#fs-hidden").checked ? "1" : "0" });
    const r = await api("GET", `/api/fs?${q}`);
    $("#fs-path").value = r.path;
    $("#fs-roots").replaceChildren(el("option", { value: "", text: "Places…" }), ...r.roots.map(x => el("option", { value: x, text: x })));
    const items = [];
    if (r.parent) items.push(el("li", {}, el("button", { type: "button", onclick: () => loadFs(r.parent) }, "⬑ .. (up)")));
    for (const d of r.dirs) {
      const full = r.path.endsWith("/") ? r.path + d : `${r.path}/${d}`;
      items.push(el("li", {}, el("button", { type: "button", title: full, onclick: () => loadFs(full) }, `📁 ${d}`)));
    }
    if (!r.dirs.length) items.push(el("li", { class: "muted small" }, el("button", { type: "button", disabled: true }, "(no sub-folders)")));
    $("#fs-list").replaceChildren(...items);
  } catch (e) {
    $("#fs-error").textContent = e.message;
    if (!$("#fs-list").children.length && path) loadFs("");
  }
}
for (const b of $$("[data-browse]")) b.addEventListener("click", () => openFs(b.dataset.browse));
$("#fs-go").addEventListener("click", () => loadFs($("#fs-path").value.trim()));
$("#fs-path").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); loadFs($("#fs-path").value.trim()); } });
$("#fs-roots").addEventListener("change", e => { if (e.target.value) loadFs(e.target.value); });
$("#fs-hidden").addEventListener("change", () => loadFs($("#fs-path").value));
$("#fs-mkdir").addEventListener("click", async () => {
  const name = await ask({ title: "New folder", text: `Inside ${$("#fs-path").value}`, ok: "Create", input: "" });
  if (!name) return;
  const base = $("#fs-path").value.replace(/\/$/, "");
  const full = `${base}/${name}`;
  if (await act(() => api("POST", "/api/fs", { path: full }), "Folder created")) loadFs(full);
});
$("#fs-choose").addEventListener("click", () => {
  $(`#${state.fsTarget}`).value = $("#fs-path").value;
  $("#fs-dlg").close();
});

/* ------------------------------------------------------------ history */
async function loadHistory() {
  const rows = await act(() => api("GET", "/api/history?limit=200"));
  if (!rows) return;
  $("#history-empty").hidden = rows.length > 0;
  $("#history tbody").replaceChildren(...rows.map(h => el("tr", {},
    el("td", { text: when(h.started) }), el("td", { text: h.job_name }),
    el("td", {}, el("span", { class: `badge ${PHASE_CLASS[h.phase] ?? ""}`, text: PHASE[h.phase] || h.phase })),
    el("td", { class: "num", text: num(h.done_files) }), el("td", { class: "num", text: bytes(h.done_bytes) }),
    el("td", { class: "num", text: duration(h.elapsed) }), el("td", { class: "num", text: h.failed ? num(h.failed) : "" }),
    el("td", {}, el("button", { class: "small", onclick: () => showLog(h) }, "Log"),
      h.failed ? el("button", { class: "small", onclick: () => showErrors(h) }, "Errors") : null))));
}

/* ----------------------------------------------------------- settings */
async function loadConfig() { const c = await act(() => api("GET", "/api/config")); if (c) state.cfg = c; return c; }
function fillSettings() {
  const c = state.cfg;
  if (!c) return;
  const tg = c.telegram;
  $("#s-machine").value = c.machine_name || "";
  $("#s-tg-enabled").checked = !!tg.enabled;
  $("#s-tg-ids").value = (tg.allowed_ids || []).join(", ");
  $("#s-tg-chats").value = (tg.notify_chat_ids || []).join(", ");
  $("#s-tg-pct").value = tg.progress_every_percent || 0;
  $("#s-tg-min").value = tg.progress_every_minutes || 0;
  $("#s-tg-start").checked = !!tg.notify_start;
  $("#s-tg-finish").checked = !!tg.notify_finish;
  $("#s-tg-errors").checked = !!tg.notify_errors;
  $("#s-threads").value = c.defaults.threads;
  $("#s-retries").value = c.defaults.retries;
  $("#s-resume").checked = c.auto_resume !== false;
  renderTelegramState();
}
function renderTelegramState() {
  const c = state.cfg, s = state.status;
  if (!c) return;
  const tg = c.telegram, span = $("#tg-state");
  let text, cls;
  if (!tg.token) { text = "Not set up. Press “Set up bot…” to control Ferry from your phone."; cls = "muted"; }
  else if (!tg.enabled) { text = "Bot is turned off."; cls = "muted"; }
  else if (s && s.telegram) {
    const n = (tg.allowed_ids || []).length;
    text = n ? `● Connected @${s.telegram_bot || "bot"} · ${n} allowed user(s)/group(s)` : `● Connected @${s.telegram_bot || "bot"}, but nobody is allowed yet`;
    cls = n ? "ok" : "warn";
  } else if (s && s.telegram_error) { text = `✗ ${s.telegram_error}`; cls = "err"; }
  else { text = "Connecting…"; cls = "warn"; }
  span.textContent = text; span.className = cls;
  $("#tg-disconnect-btn").disabled = !tg.token;
  $("#tg-setup-btn").textContent = tg.token ? "Change bot…" : "Set up bot…";
}
$("#s-save").addEventListener("click", async () => {
  const body = {
    "telegram.allowed_ids": ids($("#s-tg-ids").value), "telegram.notify_chat_ids": ids($("#s-tg-chats").value),
    "telegram.progress_every_percent": Number($("#s-tg-pct").value) || 0,
    "telegram.progress_every_minutes": Number($("#s-tg-min").value) || 0,
    "telegram.notify_start": $("#s-tg-start").checked, "telegram.notify_finish": $("#s-tg-finish").checked,
    "telegram.notify_errors": $("#s-tg-errors").checked,
    "defaults.threads": Number($("#s-threads").value) || 8, "defaults.retries": Number($("#s-retries").value) || 0,
    "auto_resume": $("#s-resume").checked,
  };
  if (body["telegram.allowed_ids"].some(Number.isNaN) || body["telegram.notify_chat_ids"].some(Number.isNaN)) {
    toast("Telegram IDs must be numbers.", true); return;
  }
  if ($("#s-machine").value.trim()) body.machine_name = $("#s-machine").value.trim();
  body["telegram.enabled"] = $("#s-tg-enabled").checked;      // last: restarts the bot with the new settings
  const c = await act(() => api("POST", "/api/config", body), "Settings saved");
  if (c) { state.cfg = c; fillSettings(); }
});
$("#s-undo").addEventListener("click", () => loadConfig().then(fillSettings));
$("#s-theme").addEventListener("change", e => setTheme(e.target.value));
$("#theme-btn").addEventListener("click", () => setTheme(THEMES[(THEMES.indexOf(theme()) + 1) % THEMES.length]));
$("#tg-test-btn").addEventListener("click", async () => {
  const r = await act(() => api("POST", "/api/telegram/test"));
  if (r) r.ok ? toast(`Bot @${r.bot} works. Test message sent to ${(r.sent_to || []).length} chat(s).`)
             : toast(`Problem: ${r.error}`, true);
});
$("#tg-disconnect-btn").addEventListener("click", async () => {
  if (!await ask({ title: "Disconnect the bot?", text: "The bot token is removed from this server and the bot stops answering.",
                   ok: "Disconnect", danger: true })) return;
  const c = await act(() => api("POST", "/api/config", { "telegram.token": "", "telegram.enabled": false }), "Disconnected");
  if (c) { state.cfg = c; fillSettings(); }
});
$("#pw-form").addEventListener("submit", async e => {
  e.preventDefault();
  if ($("#pw-new").value !== $("#pw-new2").value) { toast("The two new passwords are different.", true); return; }
  const ok = await act(() => api("POST", "/api/web/password", { current: $("#pw-current").value, new: $("#pw-new").value }),
    "Password changed. Other browsers were signed out.");
  if (ok) e.target.reset();
});
async function loadAbout() {
  const i = await act(() => api("GET", "/api/web/info"));
  if (!i) return;
  const svc = i.system_service || {};
  const rows = [["Ferry version", i.version], ["Signed in as", i.user],
    ["Addresses", i.urls.join("  ")], ["Connection", i.tls ? "HTTPS" : "HTTP (unencrypted — fine on a trusted network)"],
    ["Runs as", svc.installed ? `system service (${svc.active || "unknown"})` : "started by hand (ferry web run)"],
    ["Data folder", i.data_dir]];
  $("#about").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v || "" })]));
}

/* ------------------------------------------------------ telegram setup */
$("#tg-setup-btn").addEventListener("click", () => {
  $("#tg-token").value = "";
  $("#tg-machine").value = (state.cfg && state.cfg.machine_name) || "";
  $("#tg-token-state").textContent = "";
  $("#tg-step2").hidden = true;
  $("#tg-found").replaceChildren();
  $("#tg-finish").disabled = true;
  $("#tg-dlg").showModal();
});
$("#tg-check").addEventListener("click", async () => {
  const st = $("#tg-token-state");
  st.className = ""; st.textContent = "Checking…";
  try {
    const r = await api("POST", "/api/telegram/setup/start", { token: $("#tg-token").value });
    st.className = "ok-text"; st.textContent = `✓ Token works: bot @${r.bot}`;
    const t = $("#tg-step2-text");
    t.replaceChildren("Open ", el("a", { href: `https://t.me/${r.bot}`, target: "_blank", rel: "noopener noreferrer", text: `t.me/${r.bot}` }),
      " on your phone or computer and press Start. Everyone who should control this server can do the same. For a group, add the bot to it and send ",
      el("code", { text: `/start@${r.bot}` }), " there.");
    $("#tg-step2").hidden = false;
    $("#tg-finish").disabled = false;
    tgPoll();
  } catch (e) { st.className = "error"; st.textContent = `✗ ${e.message}`; }
});
async function tgPoll() {
  clearTimeout(state.tgTimer);
  if (!$("#tg-dlg").open) return;
  try {
    const r = await api("POST", "/api/telegram/setup/status");
    const ul = $("#tg-found");
    for (const f of r.found) {
      if (ul.querySelector(`[data-id="${f.id}"]`)) continue;
      const label = f.type === "person" ? `👤 ${f.name}${f.username ? ` (@${f.username})` : ""} — ID ${f.id}`
                                        : `👥 Group “${f.name}” — ID ${f.id} (everyone in it can control this server)`;
      ul.append(el("li", { dataset: { id: f.id } }, el("label", { class: "check" },
        el("input", { type: "checkbox", value: String(f.id), checked: f.type === "person" }), `Allow ${label}`)));
    }
    $("#tg-waiting").textContent = r.error ? `⚠ ${r.error}` : (r.found.length ? "Got it. Waiting for more… or press Finish." : "Waiting for messages…");
  } catch { /* keep trying */ }
  state.tgTimer = setTimeout(tgPoll, 1500);
}
$("#tg-finish").addEventListener("click", async () => {
  const allowed = $$("#tg-found input:checked").map(x => Number(x.value));
  if (!allowed.length && !await ask({ title: "Nobody is allowed yet",
      text: "The bot will ignore everyone until you add an ID (send /whoami to the bot). Continue?", ok: "Continue" })) return;
  clearTimeout(state.tgTimer);
  $("#tg-finish").disabled = true;              // so closing the dialog doesn't cancel the setup
  const r = await act(() => api("POST", "/api/telegram/setup/finish", { allowed, machine_name: $("#tg-machine").value.trim() }));
  $("#tg-dlg").close();
  if (r) r.ok ? toast(`Connected! @${r.bot} sent a test message.`) : toast(`Saved, but the test message failed: ${r.error}`, true);
  await loadConfig(); fillSettings(); poll();
});
$("#tg-cancel").addEventListener("click", () => $("#tg-dlg").close());
$("#tg-dlg").addEventListener("close", () => {
  clearTimeout(state.tgTimer);
  if (!$("#tg-finish").disabled) act(() => api("POST", "/api/telegram/setup/cancel"));
  $("#tg-finish").disabled = true;
});

/* --------------------------------------------------------------- start */
applyTheme();
(async () => {
  try {
    const me = await api("GET", "/auth/me");
    if (me.logged_in) await showApp(me); else showLogin(me);
  } catch { showLogin(); }
})();

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { CONFIG } from './config.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, min = 2) => `${n < 0 ? '-' : ''}${CONFIG.CURRENCY}${Math.abs(Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: 2 })}`;
// Everything is stored in Rs. A customer set to USD sees documents converted at the CBSL selling rate of the 15th of the document's month (Settings, USD rates); an earlier month's rate is used if that month has none.
const curOf = (c) => (c?.currency === 'USD' ? 'USD' : 'LKR');
const usdFmt = (n, min = 2) => `${n < 0 ? '-' : ''}US$${Math.abs(Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: 2 })}`;
const rv = (x) => +(x?.r ?? x); // a month's rate is a number (typed in) or {r, auto: true} (filled in from the public rate API)
const fxFor = (rates, iso) => { const m = String(iso || '').slice(0, 7); const k = Object.keys(rates || {}).filter((x) => x <= m && rv(rates[x]) > 0).sort().at(-1); return k ? { month: k, rate: Math.ceil(rv(rates[k])), auto: !!rates[k].auto } : null; };
// Months from the last six whose 15th has passed and that have no rate yet are filled in once per visit from a free public API (market USD→LKR rate on the 15th, not CBSL's own figure); typed-in rates are never overwritten.
let fxTried = false;
async function autoRates() {
  if (fxTried) return; fxTried = true;
  const rates = { ...(S.usd_rates || {}) }, now = new Date(); let changed = false;
  for (let i = 0; i < 6; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 15);
    const m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (d > now || rv(rates[m]) > 0) continue;
    try {
      const j = await (await fetch(`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${m}-15/v1/currencies/usd.json`, { signal: AbortSignal.timeout(8000) })).json();
      const r = Math.ceil(j.usd.lkr); // whole rupees, rounded up
      if (r > 1 && r < 10000) { rates[m] = { r, auto: true }; changed = true; }
    } catch { /* offline or not published yet: try again next visit */ }
  }
  if (changed) { await q(sb.from('settings').upsert({ id: 1, usd_rates: rates })); S = { ...S, usd_rates: rates }; }
}

let dm = money; // money formatter of the document on screen (set in view())
const fdate = (iso) => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(',', '') : '';
const ldate = (iso, sep = ' ') => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/ /g, sep) : '';
const SECTIONS = { arrival: 'Arrival Transfers', departure: 'Departure Transfers', colombo: 'Traveling' };
// internal key 'colombo' kept so older saved documents still open; it is shown as "Traveling".
const KINDS = { airport: 'Airport pick-ups & drops', colombo: 'Traveling', both: 'Airport pick-ups & drops and Traveling' };
const KIND_SECTIONS = { airport: ['arrival', 'departure'], colombo: ['colombo'], both: ['arrival', 'departure', 'colombo'] };
const VEHICLES = ['Car (Prius/Axio)', 'Van 9 Seater', 'Van 14 Seater', 'Bus 37 Seater Luxury Coach', 'Bus 45 Seater Coach'];
const kindOf = (d) => {
  if (d.data?.kind) return d.data.kind;
  const s = new Set((d.items || []).map((i) => i.section === 'colombo' ? 'c' : 'a'));
  return s.has('c') && s.has('a') ? 'both' : s.has('c') ? 'colombo' : 'airport';
};
const vehicleSelect = (attrs, cur) => `<select ${attrs}><option value="">Select…</option>${(VEHICLES.includes(cur) || !cur ? VEHICLES : [cur, ...VEHICLES]).map((o) => `<option ${o === cur ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
const newItem = (section = 'arrival') => ({ section, flight: '', airline: '', activity: '', comments: '', pickup: '', dropoff: '', date: '', time: '', guests: 1, vehicle: '', fleet: [{ vehicle: '', qty: 1 }], pickup_date: '', pickup_time: '', rate: 0 });
// A line can need several vehicles, e.g. 4 vans + 2 buses: `fleet` is the list, `vehicle` its printed text.
const fleetOf = (i) => Array.isArray(i.fleet) && i.fleet.length ? i.fleet : [{ vehicle: i.vehicle || '', qty: 1 }];
const fleetText = (f) => f.filter((x) => x.vehicle).map((x) => (+x.qty > 1 ? `${+x.qty} × ` : '') + x.vehicle).join(' + ');
// the most of each vehicle type any one service needs, e.g. "4 × Van 9 Seater + 2 × Bus 45 Seater Coach"
const fleetSummary = (items) => { const m = new Map(); for (const i of items || []) for (const x of fleetOf(i)) if (x.vehicle) m.set(x.vehicle, Math.max(m.get(x.vehicle) || 0, Math.max(1, +x.qty || 1))); return fleetText([...m].map(([vehicle, qty]) => ({ vehicle, qty }))); };
// Agreements and invoices built from a quotation follow it: when the quotation is saved, their lines and total are refreshed
// (agreements always; invoices unless already paid or cancelled). Cost, actual cost and vehicle assignments stay on the quotation only.
async function syncLinked(qt) {
  const strip = ({ cost: _c, actual_cost: _a, assign: _s, ...i }) => i;
  const docs = await q(sb.from('documents').select('id,type,status,data').in('type', ['agreement', 'invoice']).or(`data->>quotation_id.eq.${qt.id},data->>quotation.eq.${qt.number}`));
  for (const x of docs.filter((y) => ['agreement', 'invoice'].includes(y.type) && !['paid', 'cancelled'].includes(y.status) && (!y.data?.quotation_id || y.data.quotation_id === qt.id)))
    await q(sb.from('documents').update({ customer_id: qt.customer_id, items: qt.items.map(strip), total: qt.total, data: { ...x.data, quotation: qt.number, quotation_id: qt.id, kind: qt.kind, fx: qt.fx, ...(x.type === 'agreement' ? { vehicle: fleetSummary(qt.items) } : {}) } }).eq('id', x.id));
}
const vehicleCount = (i) => fleetOf(i).reduce((n, x) => n + (x.vehicle ? Math.max(1, +x.qty || 1) : 0), 0) || 1;
const today = () => new Date().toLocaleDateString('en-CA');
const DMIN = '2020-01-01', DMAX = '2099-12-31', MAXAMT = 999999999.99;
// "1234567.5" -> "1,234,567.5": digits and one dot only, max 2 decimals
const fmtNum = (s) => {
  const [i, ...rest] = String(s ?? '').replace(/[^\d.]/g, '').split('.');
  const int = i.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return rest.length ? `${int}.${rest.join('').slice(0, 2)}` : int;
};
const parseNum = (s) => +String(s ?? '').replace(/,/g, '') || 0;
// reformat a money input as the user types, keeping the caret next to the same digit
const liveMoney = (el) => {
  const digits = el.value.slice(0, el.selectionStart).replace(/[^\d.]/g, '').length;
  el.value = fmtNum(el.value);
  let p = 0, n = 0;
  while (p < el.value.length && n < digits) { if (/[\d.]/.test(el.value[p])) n++; p++; }
  el.setSelectionRange(p, p);
};
const r2 = (n) => Math.round(n * 100) / 100;
// Payment schedule of an invoice: instalments with a percentage each. The amounts are always computed from the
// current total (last instalment takes the rounding difference). Old invoices without a plan count as one 100% payment.
const schedule = (d) => {
  const total = Number(d.total) || 0;
  const rows = d.data?.payments?.length ? d.data.payments : [{ label: 'Full payment', percent: 100, due: d.due_date || '', paid: false, paidDate: '' }];
  let acc = 0;
  return rows.map((r, i) => {
    const amount = i === rows.length - 1 ? r2(total - acc) : Math.round(total * (+r.percent || 0)) / 100;
    acc += amount;
    const paid = d.status === 'paid' ? true : !!r.paid;
    return { ...r, amount, paid, paidDate: r.paidDate || (paid && d.status === 'paid' ? d.issue_date : '') };
  });
};
const paidOf = (d) => r2(schedule(d).filter((s) => s.paid).reduce((a, s) => a + s.amount, 0));
const statusLabel = (d) => {
  if (d.type !== 'invoice' || d.status === 'paid' || d.status === 'cancelled' || !(Number(d.total) > 0)) return d.status;
  const p = paidOf(d);
  return p > 0 ? `${d.status} · ${Math.round(p / Number(d.total) * 100)}% paid` : d.status;
};
const ym = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const LABEL = { invoice: 'Invoice', quotation: 'Quotation', agreement: 'Service Agreement' };
const PREFIX = { invoice: 'INV', quotation: 'QUO', agreement: 'AGR' };
const STATUS = { invoice: ['draft', 'sent', 'paid', 'cancelled'], quotation: ['draft', 'sent', 'accepted', 'rejected'], agreement: ['draft', 'signed', 'cancelled'] };

const configured = CONFIG.SUPABASE_URL.startsWith('https://');
const sb = configured ? createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY) : null;
const q = async (p) => { const { data, error } = await p; if (error) throw error; return data; };

/* ---------- auth ---------- */
function show(app) { $('#login').hidden = app; $('#app').hidden = !app; }
async function boot() {
  if (!configured) { show(false); $('#loginErr').textContent = 'Setup needed: add your Supabase URL and anon key in config.js (see README).'; return; }
  const { data: { session } } = await sb.auth.getSession();
  show(!!session);
  if (session) route();
  // The auth library re-fires SIGNED_IN every time the tab regains focus. Only react to a real sign-in
  // (app still hidden), otherwise the page re-renders and wipes whatever is typed in a form.
  sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_IN' && $('#app').hidden) { show(true); route(); } if (ev === 'SIGNED_OUT') show(false); });
}
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!configured) return;
  const { error } = await sb.auth.signInWithPassword({ email: $('#email').value, password: $('#password').value });
  $('#loginErr').textContent = error ? 'Sign in failed: check your email and password.' : '';
};
$('#logout').onclick = () => sb.auth.signOut();

/* ---------- router ---------- */
let S = { name: 'Shammi Travels', address: '', phone: '', email: '', signatory: '', bank: '', subsidiary: '', pv: '', terms: '', discord_webhook: '', flight_api_key: '', usd_rates: {} };
let settingsLoaded = false;
async function loadSettings() {
  if (settingsLoaded) return;
  const row = await q(sb.from('settings').select('*').eq('id', 1).maybeSingle());
  if (row) S = { ...S, ...row };
  settingsLoaded = true;
}

// route(true) redraws the current page in place after an action (save, status change, delete): no "Loading…" flash, scroll position and open sections kept
async function route(soft) {
  if (!sb) return;
  soft = soft === true;
  const [page = 'dashboard', a, b, c, e5] = location.hash.replace(/^#\//, '').split('/');
  document.querySelectorAll('nav a').forEach((l) => l.classList.toggle('on', l.getAttribute('href') === `#/${page === 'customer' ? 'customers' : page === 'templates' ? 'settings' : page}${page === 'list' ? '/' + a : ''}`));
  const v = $('#view');
  const keep = soft ? { y: window.scrollY, open: [...v.querySelectorAll('details')].map((d) => d.open) } : null;
  if (!soft) v.innerHTML = '<p class="muted">Loading…</p>';
  try {
    await loadSettings();
    await autoRates().catch(() => {});
    const fn = { dashboard, customers, customer, list, edit, view, settings, profit, providers, templates, reports, schedule: scheduleView }[page] || dashboard;
    await fn(v, a, b, c, e5);
    if (keep) { const ds = [...v.querySelectorAll('details')]; if (ds.length === keep.open.length) ds.forEach((d, i) => { d.open = keep.open[i]; }); window.scrollTo(0, keep.y); }
  } catch (e) { v.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
window.addEventListener('hashchange', () => route());

/* ---------- dashboard ---------- */
async function dashboard(v) {
  const docs = await q(sb.from('documents').select('id,type,number,status,total,issue_date,customer_id,data,customers(name)').order('created_at', { ascending: false }));
  const inv = docs.filter((d) => d.type === 'invoice' && d.status !== 'cancelled');
  const quo = docs.filter((d) => d.type === 'quotation');
  const sum = (a) => a.reduce((s, d) => s + Number(d.total), 0);
  const sched = inv.flatMap((d) => schedule(d).map((s) => ({ ...s, d })));
  const paidAmt = sched.filter((s) => s.paid).reduce((a, s) => a + s.amount, 0), owedAmt = sched.filter((s) => !s.paid).reduce((a, s) => a + s.amount, 0);
  const paidInv = inv.filter((d) => paidOf(d) > 0).length, owedInv = inv.filter((d) => paidOf(d) < Number(d.total) - 0.005).length;
  const open = quo.filter((d) => d.status === 'sent' || d.status === 'draft');
  const months = [...Array(6)].map((_, i) => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 5 + i); return ym(d); });
  const rev = months.map((m) => sched.filter((s) => s.paid && String(s.paidDate || s.d.issue_date).startsWith(m)).reduce((a, s) => a + s.amount, 0));
  const max = Math.max(...rev, 1);
  v.innerHTML = `
    <h2>Dashboard</h2>
    <div class="grid">
      <div class="card stat"><span class="muted">Paid</span><b>${money(paidAmt)}</b>${paidInv} invoices</div>
      <div class="card stat"><span class="muted">Outstanding</span><b>${money(owedAmt)}</b>${owedInv} invoices</div>
      <div class="card stat"><span class="muted">Open quotations</span><b>${money(sum(open))}</b>${open.length} quotations</div>
      <div class="card stat"><span class="muted">Agreements</span><b>${docs.filter((d) => d.type === 'agreement').length}</b>on file</div>
    </div>
    <div class="card"><h3>Paid revenue, last 6 months</h3>
      <div class="bars">${rev.map((r, i) => `<div class="bar" title="${money(r)}"><i style="height:${(r / max) * 100}%"></i>${months[i].slice(2)}</div>`).join('')}</div></div>
    <div class="card"><div class="row"><h3>Create</h3><span>
      <a href="#/edit/invoice"><button class="primary">New invoice</button></a>
      <a href="#/edit/quotation"><button>New quotation</button></a>
      <a href="#/edit/agreement"><button>New agreement</button></a></span></div>
      <h3>Recent</h3>${table(docs.slice(0, 8))}</div>`;
}

/* ---------- lists ---------- */
const table = (rows, hideCust = false) => rows.length ? `<div class="tablewrap"><table><thead><tr><th>No.</th>${hideCust ? '' : '<th>Customer</th>'}<th>Date</th><th class="num">Total</th><th>Status</th></tr></thead><tbody>${rows.map((d) =>
  `<tr><td><a href="#/view/${d.id}">${esc(d.number)}</a></td>${hideCust ? '' : `<td><a href="#/customer/${d.customer_id}">${esc(d.customers?.name)}</a></td>`}<td>${esc(d.issue_date)}</td><td class="num">${d.total > 0 ? money(d.total) : '-'}</td><td>${esc(statusLabel(d))}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nothing here yet.</p>';

async function list(v, type = 'invoice') {
  const rows = await q(sb.from('documents').select('id,type,number,status,total,issue_date,customer_id,data,customers(name)').eq('type', type).order('created_at', { ascending: false }));
  v.innerHTML = `<div class="row"><h2>${LABEL[type]}s</h2><a href="#/edit/${type}"><button class="primary">New ${LABEL[type].toLowerCase()}</button></a></div><div class="card">${table(rows)}</div>`;
}

/* ---------- formatting guide shown under every terms & conditions box ---------- */
const termsGuide = `<details class="guide"><summary>Formatting guide for terms &amp; conditions</summary>
  <p>Write one item per line. The first characters of a line decide how it prints:</p>
  <table class="gtbl"><thead><tr><th>Type this</th><th>It prints as</th></tr></thead><tbody>
    <tr><td><code># 5. Payment Terms</code></td><td>A bold clause heading</td></tr>
    <tr><td><code>Plain text on its own line</code></td><td>A normal paragraph</td></tr>
    <tr><td><code>- Smoking is not allowed</code></td><td>A bullet point (• …)</td></tr>
    <tr><td><code>1. Payment is due in 7 days</code></td><td>A numbered item (keep the number you type)</td></tr>
    <tr><td><code>| Notice | Charge</code><br><code>| 7 days or more | No charge</code></td><td>A table. Start each row with <code>| </code> and separate cells with <code> | </code>. The first row is the grey header, and rows on consecutive lines form one table.</td></tr>
    <tr><td><code>{{bank}}</code> (alone on a line)</td><td>Your bank details from Settings</td></tr>
  </tbody></table>
  <p>Example:</p>
  <pre># 6. Cancellation Policy
The following charges apply:
| Notice received | Charge
| 8 days or more | No charge
| 7 days or less | 50% of the hire value
- Written notice is required.
1. First numbered point.
# 7. Bank Details
Payments shall be made to:
{{bank}}</pre>
  <p class="muted">Tips: blank lines are ignored. Bold, italics and links are not supported. If none of the markers above are used, every line prints as a bullet. Maximum 20,000 characters.</p>
</details>`;

/* ---------- settings ---------- */
async function settings(v) {
  const f = (k, label, attrs = 'maxlength="200"') => `<label>${label}<input name="${k}" value="${esc(S[k])}" ${attrs}></label>`;
  v.innerHTML = `<h2>Settings</h2><p><a href="#/templates">Message templates</a> (email and WhatsApp drafts for each stage)</p><form id="sf" class="card">
    <p class="muted">Printed on invoices, quotations and agreements. Stored in your database, behind login.</p>
    <div class="grid">${f('name', 'Business name')}${f('address', 'Address')}${f('phone', 'Phone', 'type="tel" pattern="[0-9+ ]{7,20}" maxlength="20" title="7 to 20 characters: digits, + and spaces"')}${f('email', 'Email', 'type="email" maxlength="120"')}${f('signatory', 'Authorized signatory (agreements)')}</div>
    <div class="grid">${f('subsidiary', 'Subsidiary line (printed under the name in every document header)', 'maxlength="120" placeholder="e.g. A subsidiary of …"')}${f('pv', 'Company PV number', 'maxlength="30" pattern="[A-Za-z0-9 ]{3,30}" title="Letters, digits and spaces"')}</div>
    <label>Bank details (one line each, e.g. “Bank: …”, “Account Number: …”)<textarea name="bank" rows="7" maxlength="1000">${esc(S.bank)}</textarea></label>
    <label>Discord webhook URL (booking reminders are posted to this channel)
      <input name="discord_webhook" type="url" autocomplete="off" maxlength="300" pattern="https://(discord|discordapp)\\.com/api/webhooks/.+" title="A Discord webhook link: https://discord.com/api/webhooks/…" value="${esc(S.discord_webhook)}" placeholder="https://discord.com/api/webhooks/…"></label>
    <p class="muted">Posts today's services at 7:00 am, tomorrow's at 6:00 pm, payments due, an alert 3 hours before each flight, and an alert 1 hour before any service that still has no vehicle (Sri Lanka time). Save, then <button type="button" id="dtest">Send a test to Discord</button> <span id="dok" role="status"></span></p>
    <details class="guide"><summary>How to get the Discord webhook link</summary>
      <ol><li>Open Discord and pick the server and channel where reminders should appear (create a private channel such as <b>#bookings</b> first if you like).</li>
        <li>Click the gear next to the channel name (<b>Edit Channel</b>) → <b>Integrations</b> → <b>Webhooks</b> → <b>New Webhook</b>.</li>
        <li>Name it (e.g. Shammi Travels), check the channel, then click <b>Copy Webhook URL</b>.</li>
        <li>Paste it in the box above (it starts with <code>https://discord.com/api/webhooks/</code>) and press <b>Save settings</b>.</li>
        <li>Press <b>Send a test to Discord</b>: a confirmation message plus today's and tomorrow's services should appear.</li></ol>
      <p class="muted">Anyone with this link can post to the channel, so keep it private. To stop reminders, empty the box and save; to replace a leaked link, delete the webhook in Discord and make a new one.</p></details>
    <label>Flight status API key (AeroDataBox on RapidAPI)
      <input name="flight_api_key" type="password" autocomplete="off" maxlength="100" pattern="[A-Za-z0-9_\\-]{20,100}" title="The X-RapidAPI-Key value: 20 to 100 letters and digits" value="${esc(S.flight_api_key)}"></label>
    <p class="muted">Turns on live flight status on the Schedule page and Discord alerts when a flight is delayed, cancelled, landed or departed. Get a key at rapid.aerodatabox.com (the free plan allows about 200 checks a month, roughly 28 flights).</p>
    <details class="guide"><summary>How to get the flight status key</summary>
      <ol><li>Go to <b>rapidapi.com</b> and create a free account.</li>
        <li>Search for <b>AeroDataBox</b> (by “aedbx”) and open it.</li>
        <li>Open <b>Pricing</b> and subscribe to the <b>Basic (free)</b> plan. No card is needed for the free plan.</li>
        <li>On the <b>Endpoints</b> tab, find the <code>X-RapidAPI-Key</code> in the code snippet panel and copy its value (20 or more letters and digits).</li>
        <li>Paste it in the box above and press <b>Save settings</b>.</li>
        <li>Open the <b>Schedule</b> page: the <b>Check the next flight now</b> button appears, and flights within the next 24 hours get a status line.</li></ol>
      <p class="muted">Only accepted quotations with a flight number (like SQ468), a date and a 24-hour time are checked, and each check uses 2 of the plan's monthly units, so flights are checked sparingly. Errors such as “key rejected” or “quota used up” show on the flight's line.</p></details>
    <label>Standard agreement terms
      <textarea name="terms" rows="14" maxlength="20000">${esc(S.terms)}</textarea></label>
    ${termsGuide}
    <button class="primary">Save settings</button> <span id="ok" class="muted" role="status"></span></form>
    <div class="card" id="fxc"><h3>US dollar rates</h3>
      <p class="muted">Everything is kept in Rs. Customers billed in US$ see documents converted at the Central Bank of Sri Lanka USD selling rate on the 15th of the document's month. Rates marked <i>auto</i> are filled in each month from a free public exchange-rate service (the market rate on the 15th, which can differ a little from CBSL's own selling rate). Typing a rate for a month replaces it, and typed rates are never overwritten. A month with no rate uses the latest earlier one.</p>
      <div class="tablewrap"><table><thead><tr><th>Month</th><th class="num">Rs per US$1</th><th></th></tr></thead><tbody>${Object.entries(S.usd_rates || {}).sort().reverse().map(([m, r]) => `<tr><td>${esc(m)}</td><td class="num">${esc(fmtNum(String(Math.ceil(rv(r)))))}${r?.auto ? ' <span class="muted">auto</span>' : ''}</td><td><button type="button" class="mini" data-fxedit="${esc(m)}" data-r="${esc(rv(r))}">Change</button> <button type="button" class="mini danger" data-fxdel="${esc(m)}">Delete</button></td></tr>`).join('') || '<tr><td colspan="3" class="muted">No rates yet.</td></tr>'}</tbody></table></div>
      <form id="fxf" class="grid"><label>Month <input type="month" name="m" required></label><label>Rate on the 15th (Rs per US$1, whole rupees) <input name="r" inputmode="numeric" autocomplete="off" maxlength="6" required></label>
        <div><button class="primary">Save rate</button> <span id="fxok" class="muted" role="status"></span></div></form></div>`;
  const saveRates = async (rates) => { await q(sb.from('settings').upsert({ id: 1, usd_rates: rates })); S = { ...S, usd_rates: rates }; route(true); };
  $('#fxf').oninput = (e) => { if (e.target.name === 'r') e.target.value = e.target.value.replace(/\D/g, ''); };
  $('#fxf').onsubmit = async (e) => {
    e.preventDefault();
    const m = e.target.m.value, r = Math.ceil(parseNum(e.target.r.value));
    if (!(r > 1 && r < 10000)) return alert('Enter the rate in rupees per US$1, for example 300.50.');
    try { await saveRates({ ...(S.usd_rates || {}), [m]: r }); } catch (err) { alert(err.message); }
  };
  $('#fxc').onclick = async (e) => {
    const ed = e.target.closest('[data-fxedit]');
    if (ed) { const f = $('#fxf'); f.m.value = ed.dataset.fxedit; f.r.value = Math.ceil(+ed.dataset.r); f.r.focus(); return; }
    const b = e.target.closest('[data-fxdel]'); if (!b || !confirm(`Delete the rate for ${b.dataset.fxdel}?`)) return;
    const rates = { ...(S.usd_rates || {}) }; delete rates[b.dataset.fxdel];
    try { await saveRates(rates); } catch (err) { alert(err.message); }
  };
  $('#dtest').onclick = async () => {
    $('#dok').textContent = 'Sending…';
    try { const r = await q(sb.rpc('discord_test')); $('#dok').textContent = r === 'sent' ? 'Sent. Check the Discord channel.' : 'No valid webhook is saved yet: paste the link above and Save settings first.'; }
    catch (err) { $('#dok').textContent = `Could not send: ${err.message}`; }
  };
  $('#sf').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const row = Object.fromEntries([...new FormData(e.target)].map(([k, x]) => [k, String(x).trim()]));
      await q(sb.from('settings').upsert({ id: 1, ...row }));
      S = { ...S, ...row };
      $('#ok').textContent = 'Saved.';
    } catch (err) { alert(err.message); }
  };
}

/* ---------- cost vs profit: per quotation line, an estimated cost (stored as `cost`) and an actual cost (`actual_cost`) ---------- */
const lineVal = (i, k) => (i[k] === undefined || i[k] === null || i[k] === '') ? null : +i[k];
const itemCost = (i) => lineVal(i, 'cost');
const pct = (n) => n === null ? '—' : `${n.toFixed(1)}%`;
// margin = profit as a share of the price; markup = profit on top of cost (60% markup ≈ 37.5% margin)
const mm = (rev, cost) => `${pct(rev ? (rev - cost) / rev * 100 : null)} margin · ${pct(cost ? (rev - cost) / cost * 100 : null)} markup`;
// totals over the lines that have that kind of cost, so a half-filled quotation is never compared with a full one
const sideOf = (items, k) => {
  const has = items.filter((i) => lineVal(i, k) !== null);
  const cost = has.reduce((s, i) => s + lineVal(i, k), 0), rev = has.reduce((s, i) => s + (+i.rate || 0), 0);
  return { n: has.length, cost, rev, profit: rev - cost, margin: rev ? (rev - cost) / rev * 100 : null, markup: cost ? (rev - cost) / cost * 100 : null };
};
const profitOf = (items) => {
  const e = sideOf(items, 'cost'), a = sideOf(items, 'actual_cost'), both = items.filter((i) => lineVal(i, 'cost') !== null && lineVal(i, 'actual_cost') !== null);
  return { total: items.length, e, a, variance: both.reduce((s, i) => s + lineVal(i, 'actual_cost') - lineVal(i, 'cost'), 0), nBoth: both.length };
};
const statCard = (label, val, sub = '', neg = false) => `<div class="card stat"><span class="muted">${label}</span><b class="${neg ? 'neg' : ''}">${val}</b>${sub}</div>`;

async function profit(v, id) {
  if (id) return profitDetail(v, id);
  const rows = await q(sb.from('documents').select('id,number,status,total,issue_date,customer_id,items,customers(name)').eq('type', 'quotation').order('created_at', { ascending: false }));
  const calc = rows.map((d) => ({ d, p: profitOf(d.items) })), ok = (x) => x.d.status !== 'rejected';
  const E = calc.filter((x) => ok(x) && x.p.e.n), A = calc.filter((x) => ok(x) && x.p.a.n);
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const ep = sum(E, (x) => x.p.e.profit), ap = sum(A, (x) => x.p.a.profit), ar = sum(A, (x) => x.p.a.rev), vr = sum(calc.filter(ok), (x) => x.p.variance);
  v.innerHTML = `<div class="row"><h2>Cost vs Profit</h2><button type="button" id="xl">Download Excel</button></div>
    <div class="grid">
      ${statCard('Estimated cost', money(sum(E, (x) => x.p.e.cost)), `${E.length} quotations`)}
      ${statCard('Actual cost', money(sum(A, (x) => x.p.a.cost)), `${A.length} quotations`)}
      ${statCard('Estimated profit', money(ep), mm(sum(E, (x) => x.p.e.rev), sum(E, (x) => x.p.e.cost)), ep < 0)}
      ${statCard('Actual profit', money(ap), mm(ar, sum(A, (x) => x.p.a.cost)), ap < 0)}
      ${statCard('Cost variance', money(vr), 'actual − estimated, lines with both', vr > 0)}
    </div>
    <div class="card"><p class="muted">Open a quotation to enter the estimated cost (what you expect to pay) and the actual cost (what you really paid) for each line. Profit = quotation rate − cost. Cost variance above zero means you spent more than estimated.</p>
    ${rows.length ? `<div class="tablewrap"><table><thead><tr><th>Quotation</th><th>Customer</th><th>Status</th><th class="num">Revenue</th><th class="num">Est. cost</th><th class="num">Actual cost</th><th class="num">Est. profit</th><th class="num">Actual profit</th><th class="num">Margin</th><th class="num">Markup</th></tr></thead><tbody>${calc.map(({ d, p }) => {
      const part = (s) => s.n && s.n < p.total ? `<br><span class="muted">${s.n}/${p.total} lines</span>` : '';
      return `<tr><td><a href="#/profit/${d.id}">${esc(d.number)}</a></td><td>${esc(d.customers?.name)}</td><td>${esc(d.status)}</td><td class="num">${money(d.total)}</td>
       <td class="num">${p.e.n ? money(p.e.cost) : '—'}${part(p.e)}</td><td class="num">${p.a.n ? money(p.a.cost) : '—'}${part(p.a)}</td>
       <td class="num ${p.e.profit < 0 ? 'neg' : ''}">${p.e.n ? money(p.e.profit) : '—'}</td><td class="num ${p.a.profit < 0 ? 'neg' : ''}">${p.a.n ? money(p.a.profit) : '—'}</td>
       <td class="num">${p.a.n ? pct(p.a.margin) : p.e.n ? `${pct(p.e.margin)}<br><span class="muted">est.</span>` : '—'}</td>
       <td class="num">${p.a.n ? pct(p.a.markup) : p.e.n ? `${pct(p.e.markup)}<br><span class="muted">est.</span>` : '—'}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<p class="muted">No quotations yet.</p>'}</div>`;
  const n2 = (x) => (x === null || x === undefined ? null : r2(+x));
  $('#xl').onclick = (e) => downloadXlsx(e.currentTarget, 'Cost report', {
    Quotations: [['Quotation', 'Customer', 'Status', 'Date', 'Revenue (Rs)', 'Estimated cost (Rs)', 'Actual cost (Rs)', 'Estimated profit (Rs)', 'Actual profit (Rs)', 'Margin %', 'Markup %'],
      ...calc.map(({ d, p }) => [d.number, d.customers?.name || '', d.status, d.issue_date, r2(Number(d.total)), p.e.n ? r2(p.e.cost) : null, p.a.n ? r2(p.a.cost) : null, p.e.n ? r2(p.e.profit) : null, p.a.n ? r2(p.a.profit) : null, p.a.n ? n2(p.a.margin) : p.e.n ? n2(p.e.margin) : null, p.a.n ? n2(p.a.markup) : p.e.n ? n2(p.e.markup) : null])],
    Lines: [['Quotation', 'Customer', 'Status', 'Service date', 'Service', 'Vehicle(s)', 'Provider(s)', 'Revenue (Rs)', 'Estimated cost (Rs)', 'Actual cost (Rs)', 'Profit (Rs)', 'Profit based on'],
      ...rows.flatMap((d) => (d.items || []).map((it) => { const e = lineVal(it, 'cost'), a = lineVal(it, 'actual_cost'), c = a ?? e; return [d.number, d.customers?.name || '', d.status, svcDate(it) || '', lineTitle(it), it.vehicle || fleetText(fleetOf(it)), provNames(it), r2(+it.rate || 0), n2(e), n2(a), c === null ? null : r2((+it.rate || 0) - c), a !== null ? 'actual' : e !== null ? 'estimated' : '']; }))],
  });
}

async function profitDetail(v, id) {
  const d = await q(sb.from('documents').select('*, customers(name)').eq('id', id).eq('type', 'quotation').single());
  const items = d.items;
  const cell = (k, t = '') => `<td${t}>${k}</td>`;
  const inp = (i, attr, label, val) => `<td class="num"><input class="cost" ${attr}="${i}" inputmode="decimal" autocomplete="off" placeholder="0.00" maxlength="15" aria-label="${label} for line ${i + 1}" value="${val === null ? '' : esc(fmtNum(val))}"></td>`;
  const section = (key) => {
    const idx = items.map((it, i) => i).filter((i) => items[i].section === key);
    if (!idx.length) return '';
    const cm = key === 'colombo';
    const head = cm ? '<th>Date</th><th>Activity</th>' : '<th>Flight</th><th>Airline</th><th>Date</th>';
    const first = (s) => String(s || '').split('\n')[0];
    return `<h3 class="sec2">${SECTIONS[key]}</h3><div class="tablewrap"><table><thead><tr>${head}<th>Guests</th><th>Vehicle</th><th class="num">Rate</th><th class="num">Estimated cost</th><th class="num">Actual cost</th><th class="num">Est. profit</th><th class="num">Actual profit</th><th class="num">Margin</th><th class="num">Markup</th></tr></thead><tbody>${idx.map((i) => {
      const it = items[i];
      const lead = cm ? `${cell(esc(fdate(it.date)))}${cell(esc(first(it.activity || [it.pickup, it.dropoff].filter(Boolean).join(' → '))), ` title="${esc(it.activity)}"`)}` : `${cell(esc(it.flight))}${cell(esc(it.airline))}${cell(esc(fdate(it.date)))}`;
      return `<tr>${lead}${cell(esc(it.guests))}${cell(esc(it.vehicle))}<td class="num">${money(it.rate)}</td>${inp(i, 'data-cost', 'Estimated cost', lineVal(it, 'cost'))}${inp(i, 'data-actual', 'Actual cost', lineVal(it, 'actual_cost'))}
        <td class="num" data-p="${i}">—</td><td class="num" data-ap="${i}">—</td><td class="num" data-m="${i}">—</td><td class="num" data-mu="${i}">—</td></tr>`;
    }).join('')}</tbody></table></div>`;
  };
  v.innerHTML = `<div class="row"><h2>Cost vs Profit · ${esc(d.number)}</h2><span><a href="#/view/${d.id}"><button>View quotation</button></a> <a href="#/profit"><button>All quotations</button></a></span></div>
    <p class="muted">${esc(d.customers?.name)} · ${esc(KINDS[kindOf(d)])} · status ${esc(d.status)}</p>
    <div class="grid">
      ${statCard('Revenue', '<span id="sRev"></span>')}${statCard('Estimated cost', '<span id="sEst"></span>')}${statCard('Actual cost', '<span id="sAct"></span>')}
      ${statCard('Estimated profit', '<span id="sEP"></span>', '<span id="sEM"></span>')}${statCard('Actual profit', '<span id="sAP"></span>', '<span id="sAM"></span>')}${statCard('Cost variance', '<span id="sVar"></span>', 'actual − estimated')}
    </div>
    <p class="muted" id="sNote"></p>
    <div class="card">${['arrival', 'departure', 'colombo'].map(section).join('')}
      <p id="perr" class="err" role="alert"></p>
      <button class="primary" id="psave">Save costs</button> <span id="pok" class="muted" role="status"></span></div>`;

  const rate = (i) => +items[i].rate || 0, raw = (attr, i) => v.querySelector(`[${attr}="${i}"]`).value.trim();
  const mark = (el, p) => { el.textContent = p === null ? '—' : money(p); el.className = 'num' + (p !== null && p < 0 ? ' neg' : ''); };
  const recalc = () => {
    const E = { n: 0, cost: 0, rev: 0 }, A = { n: 0, cost: 0, rev: 0 }; let rev = 0, vr = 0;
    items.forEach((_, i) => {
      rev += rate(i);
      const e = raw('data-cost', i), a = raw('data-actual', i), ec = e === '' ? null : parseNum(e), ac = a === '' ? null : parseNum(a);
      if (ec !== null) { E.n++; E.cost += ec; E.rev += rate(i); }
      if (ac !== null) { A.n++; A.cost += ac; A.rev += rate(i); }
      if (ec !== null && ac !== null) vr += ac - ec;
      mark(v.querySelector(`[data-p="${i}"]`), ec === null ? null : rate(i) - ec);
      mark(v.querySelector(`[data-ap="${i}"]`), ac === null ? null : rate(i) - ac);
      const base = ac !== null ? ac : ec, mc = v.querySelector(`[data-m="${i}"]`);
      mc.textContent = base === null || !rate(i) ? '—' : pct((rate(i) - base) / rate(i) * 100) + (ac === null ? ' est.' : ''); mc.className = 'num' + (base !== null && rate(i) - base < 0 ? ' neg' : '');
      const mu = v.querySelector(`[data-mu="${i}"]`); mu.textContent = !base ? '—' : pct((rate(i) - base) / base * 100) + (ac === null ? ' est.' : ''); mu.className = mc.className;
    });
    const ep = E.rev - E.cost, ap = A.rev - A.cost, set = (id, t, neg) => { const el = $('#' + id); el.textContent = t; el.parentElement.className = neg ? 'neg' : ''; };
    set('sRev', money(rev)); set('sEst', money(E.cost)); set('sAct', money(A.cost));
    set('sEP', money(ep), ep < 0); $('#sEM').textContent = mm(E.rev, E.cost);
    set('sAP', money(ap), ap < 0); $('#sAM').textContent = mm(A.rev, A.cost);
    set('sVar', money(vr), vr > 0);
    $('#sNote').textContent = `Estimated cost entered for ${E.n} of ${items.length} lines, actual cost for ${A.n}. Each profit figure covers only the lines that have that cost.`;
  };
  v.oninput = (e) => { if (e.target.dataset.cost !== undefined || e.target.dataset.actual !== undefined) { liveMoney(e.target); recalc(); $('#pok').textContent = ''; } };
  recalc();
  $('#psave').onclick = async () => {
    $('#perr').textContent = ''; $('#pok').textContent = '';
    const next = [];
    for (let i = 0; i < items.length; i++) {
      const { cost: _e, actual_cost: _a, ...rest } = items[i], out = { ...rest };
      for (const [attr, key, label] of [['data-cost', 'cost', 'estimated cost'], ['data-actual', 'actual_cost', 'actual cost']]) {
        const r = raw(attr, i); if (r === '') continue;
        const c = parseNum(r);
        if (c > MAXAMT) { $('#perr').textContent = `Line ${i + 1}: the ${label} is too large.`; v.querySelector(`[${attr}="${i}"]`).focus(); return; }
        out[key] = c;
      }
      next.push(out);
    }
    try { await q(sb.from('documents').update({ items: next }).eq('id', id)); items.splice(0, items.length, ...next); $('#pok').textContent = 'Saved.'; }
    catch (err) { $('#perr').textContent = err.message; }
  };
}

/* ---------- service providers: the suppliers we hire vehicles from, and the rates they charge us ---------- */
async function providers(v) {
  const [provs, rates] = await Promise.all([
    q(sb.from('service_providers').select('*').order('name')),
    q(sb.from('provider_rates').select('*').order('vehicle').order('rate')),
  ]);
  const covers = (r) => r.hours ? `${r.hours} hrs${r.included_km ? ` / ${r.included_km} km` : ''}` : r.included_km ? `First ${r.included_km} km` : '—';
  const names = [...new Set([...VEHICLES, ...rates.map((r) => r.vehicle)])];
  const rateForm = (pid) => `<form class="rf" data-prov="${pid}" novalidate><input type="hidden" name="id">
      <div class="grid">
        <label>Vehicle <input name="vehicle" list="vlist" required maxlength="80" autocomplete="off"></label>
        <label>Hours (hourly package) <input name="hours" type="number" min="0" max="72" step="any" placeholder="e.g. 12"></label>
        <label>Included km <input name="included_km" type="number" min="0" max="10000" step="any" placeholder="e.g. 100"></label>
        <label>Rate (${CONFIG.CURRENCY}) <input name="rate" data-money inputmode="decimal" autocomplete="off" maxlength="15" required placeholder="0.00"></label>
        <label>Extra per km (${CONFIG.CURRENCY}) <input name="extra_km_rate" data-money inputmode="decimal" autocomplete="off" maxlength="15" placeholder="0.00"></label>
      </div>
      <p class="muted">The rate covers the hours and km above. “Extra per km” is charged for every km beyond the included km.</p>
      <label>Notes <textarea name="notes" rows="2" maxlength="600"></textarea></label>
      <p class="err rerr" role="alert"></p>
      <button class="primary">Save rate</button> <button type="button" data-rcancel>Cancel</button></form>`;
  const card = (p) => {
    const rs = rates.filter((r) => r.provider_id === p.id);
    return `<div class="card" data-prov="${p.id}">
      <div class="row"><h3>${esc(p.name)}</h3><span><button type="button" data-pedit="${p.id}">Edit</button> <button type="button" class="danger" data-pdel="${p.id}">Delete</button></span></div>
      <p class="muted">${esc([p.phone, p.email].filter(Boolean).join(' · '))}${p.notes ? ` — ${esc(p.notes)}` : ''}</p>
      ${rs.length ? `<div class="tablewrap"><table><thead><tr><th>Vehicle</th><th>Covers</th><th class="num">Rate</th><th class="num">Extra per km</th><th>Notes</th><th></th></tr></thead><tbody>${rs.map((r) =>
        `<tr><td>${esc(r.vehicle)}</td><td>${esc(covers(r))}</td><td class="num">${money(r.rate)}</td><td class="num">${r.extra_km_rate === null ? '—' : money(r.extra_km_rate)}</td><td class="pnote">${esc(r.notes)}</td>
         <td class="num"><button type="button" data-redit="${r.id}">Edit</button> <button type="button" class="danger" data-rdel="${r.id}">Delete</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No rates yet.</p>'}
      <details class="guide" data-rdetails="${p.id}"><summary>Add a rate</summary>${rateForm(p.id)}</details></div>`;
  };
  v.innerHTML = `<h2>Service Providers</h2>
    <datalist id="vlist">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
    <form id="pf" class="card" novalidate><h3 id="pftitle">Add a provider</h3><input type="hidden" name="id">
      <div class="grid"><label>Name <input name="name" required maxlength="120"></label>
        <label>Phone <input name="phone" type="tel" pattern="[0-9+ ]{7,20}" maxlength="20" title="7 to 20 characters: digits, + and spaces"></label>
        <label>Email <input name="email" type="email" maxlength="120"></label></div>
      <label>Notes <textarea name="notes" rows="2" maxlength="500"></textarea></label>
      <p id="pferr" class="err" role="alert"></p>
      <button class="primary">Save provider</button> <button type="button" id="pfcancel" hidden>Cancel</button></form>
    ${provs.length ? provs.map(card).join('') : '<p class="muted">No providers yet. Add one above, then add the rates they charge.</p>'}`;

  const num = (s) => String(s).trim() === '' ? null : Number(s);
  const pf = $('#pf');
  const resetPf = () => { pf.reset(); pf.id.value = ''; $('#pftitle').textContent = 'Add a provider'; $('#pfcancel').hidden = true; $('#pferr').textContent = ''; };
  v.oninput = (e) => { if (e.target.dataset.money !== undefined) liveMoney(e.target); };

  v.onclick = async (e) => {
    const t = e.target, d = t.dataset;
    try {
      if (d.pedit) {
        const p = provs.find((x) => x.id === d.pedit);
        pf.id.value = p.id; pf.name.value = p.name; pf.phone.value = p.phone || ''; pf.email.value = p.email || ''; pf.notes.value = p.notes || '';
        $('#pftitle').textContent = `Edit ${p.name}`; $('#pfcancel').hidden = false; pf.scrollIntoView({ block: 'center' }); pf.name.focus();
      } else if (t.id === 'pfcancel') resetPf();
      else if (d.pdel) {
        const p = provs.find((x) => x.id === d.pdel), n = rates.filter((r) => r.provider_id === p.id).length;
        if (confirm(`Delete ${p.name}${n ? ` and its ${n} rate${n > 1 ? 's' : ''}` : ''}? This cannot be undone.`)) { await q(sb.from('service_providers').delete().eq('id', p.id)); route(true); }
      } else if (d.redit) {
        const r = rates.find((x) => x.id === d.redit), det = v.querySelector(`[data-rdetails="${r.provider_id}"]`), f = det.querySelector('form');
        det.open = true; det.querySelector('summary').textContent = `Edit rate: ${r.vehicle}`;
        f.id.value = r.id; f.vehicle.value = r.vehicle; f.hours.value = r.hours ?? ''; f.included_km.value = r.included_km ?? '';
        f.rate.value = fmtNum(r.rate); f.extra_km_rate.value = r.extra_km_rate === null ? '' : fmtNum(r.extra_km_rate); f.notes.value = r.notes || '';
        det.scrollIntoView({ block: 'center' }); f.vehicle.focus();
      } else if (d.rcancel !== undefined) {
        const det = t.closest('details'); det.querySelector('form').reset(); det.querySelector('[name=id]').value = ''; det.querySelector('summary').textContent = 'Add a rate'; det.querySelector('.rerr').textContent = ''; det.open = false;
      } else if (d.rdel) {
        const r = rates.find((x) => x.id === d.rdel);
        if (confirm(`Delete the ${r.vehicle} rate?`)) { await q(sb.from('provider_rates').delete().eq('id', r.id)); route(true); }
      }
    } catch (err) { alert(err.message); }
  };

  v.onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      if (f.matches('#pf')) {                                          // ---- provider (not f.id: the hidden field named "id" shadows it)
        const err = $('#pferr'); err.textContent = '';
        const row = { name: f.name.value.trim().replace(/\s+/g, ' '), phone: f.phone.value.trim(), email: f.email.value.trim(), notes: f.notes.value.trim() };
        if (!row.name) return (err.textContent = 'Enter the provider name.');
        if (!f.phone.checkValidity()) return (err.textContent = 'The phone must be 7 to 20 characters: digits, + and spaces.');
        if (!f.email.checkValidity()) return (err.textContent = 'Enter a valid email address.');
        if (provs.some((p) => p.id !== f.id.value && p.name.toLowerCase() === row.name.toLowerCase())) return (err.textContent = `A provider named “${row.name}” already exists.`);
        await q(f.id.value ? sb.from('service_providers').update(row).eq('id', f.id.value) : sb.from('service_providers').insert(row));
        route(true);
      } else if (f.classList.contains('rf')) {                         // ---- rate
        const err = f.querySelector('.rerr'); err.textContent = '';
        const bad = (m, el) => { err.textContent = m; el?.focus(); };
        const row = { provider_id: f.dataset.prov, vehicle: f.vehicle.value.trim().replace(/\s+/g, ' '), hours: num(f.hours.value), included_km: num(f.included_km.value),
          rate: parseNum(f.rate.value), extra_km_rate: f.extra_km_rate.value.trim() === '' ? null : parseNum(f.extra_km_rate.value), notes: f.notes.value.trim() };
        if (!row.vehicle) return bad('Enter the vehicle.', f.vehicle);
        if (row.hours !== null && !(row.hours > 0 && row.hours <= 72)) return bad('Hours must be between 0 and 72, or left empty.', f.hours);
        if (row.included_km !== null && !(row.included_km >= 0 && row.included_km <= 10000)) return bad('Included km must be between 0 and 10,000, or left empty.', f.included_km);
        if (!(row.rate > 0) || row.rate > MAXAMT) return bad('Enter a rate greater than 0.', f.rate);
        if (row.extra_km_rate !== null && row.extra_km_rate > MAXAMT) return bad('The extra per-km rate is too large.', f.extra_km_rate);
        if (rates.some((r) => r.provider_id === row.provider_id && r.id !== f.id.value && r.vehicle.toLowerCase() === row.vehicle.toLowerCase() && (r.hours ?? null) === row.hours && (r.included_km ?? null) === row.included_km))
          return bad('This provider already has a rate for that vehicle, hours and km. Edit it instead.', f.vehicle);
        await q(f.id.value ? sb.from('provider_rates').update(row).eq('id', f.id.value) : sb.from('provider_rates').insert(row));
        route(true);
      }
    } catch (err) { alert(err.message); }
  };
}

/* ---------- schedule: every service line of the accepted quotations, with the vehicle and driver assigned to it ---------- */
// The assignment is stored on the quotation line itself (like its cost), as `assign`.
// 'booking completed' = reserved with the provider, vehicle and driver to be assigned about an hour before the ride
const ASTATUS = ['unassigned', 'booking completed', 'assigned', 'confirmed', 'on the way', 'completed', 'cancelled'];
const lineTitle = (i) => i.section === 'colombo' ? String(i.activity || [i.pickup, i.dropoff].filter(Boolean).join(' → ') || 'Traveling').split('\n')[0] : `${i.section === 'departure' ? 'Departure' : 'Arrival'} ${i.flight || ''}`.trim();
// Several vehicles per service: the first is stored flat on `assign` (the reminders read it), the rest in `assign.more`.
const unitsOf = (a) => [a, ...(a.more || [])].filter((u) => u && (u.provider || u.vehicle_no || u.driver || u.driver_phone));
// Reads "Your Chauffer GAYAN in a TOYOTA KDH will pick you… Plate No… Mobile… Booking Ref… Category: 9 Seater" confirmations (one or several pasted together)
const parseChauffeurs = (t) => String(t || '').split(/(?=Your\s+Chauff\w*)/i).map((b) => {
  const g = (re) => (b.match(re) || [])[1]?.trim() || '', cat = g(/Category\s*:?\s*(\d+)\s*Seater/i);
  return { type: cat === '9' ? 'Van 9 Seater' : cat === '14' ? 'Van 14 Seater' : '', provider: 'Kangaroo Cabs',
    vehicle_no: g(/Plate\s*No\.?\s*:?\s*([A-Z0-9][A-Z0-9 -]{2,14}?)\s*(?:Mobile|\n|$)/i).toUpperCase(),
    driver: g(/Chauff\w*\s+([A-Za-z .'-]+?)\s+in\s/i).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()),
    driver_phone: g(/Mobile\s*:?\s*(\+?[\d ]{7,20})/i).replace(/\s+/g, ' '), ref: g(/Booking\s*Ref\s*:?\s*([A-Z0-9-]+)/i).toUpperCase() };
}).filter((u) => u.vehicle_no || u.driver || u.driver_phone);
// Airport drops: `date`/`time` are the flight's; the hotel pick-up (`pickup_date`/`pickup_time`, "Leave hotel by") is when the vehicle is needed.
const hasPickup = (i) => i.section === 'departure' && !!i.pickup_date && !!i.pickup_time;
const svcDate = (i) => hasPickup(i) ? i.pickup_date : i.date;
const svcTime = (i) => hasPickup(i) ? i.pickup_time : i.time;
const lineKey = (i) => [i.section, i.date, i.time, i.flight, i.activity].map((x) => x || '').join('|');
const flightUrl = (i) => { const c = String(i.flight || '').replace(/\s+/g, '').toLowerCase(); return i.section !== 'colombo' && /^[a-z0-9]{2}\d{1,4}[a-z]?$/.test(c) ? `https://www.flightradar24.com/data/flights/${c}` : ''; };
// "23:30", "6:45pm", "9.30 AM", "12. 00 Noon" -> minutes after midnight (unknown times sort last)
const timeMin = (t) => { const m = String(t || '').match(/(\d{1,2})\s*[:.]\s*(\d{2})\s*(am|pm)?/i); if (!m) return 1440; let h = +m[1]; const ap = (m[3] || '').toLowerCase(); if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; return h * 60 + +m[2]; };

async function scheduleView(v, mode) {
  const past = mode === 'past';
  const [docs, provs, flights] = await Promise.all([
    q(sb.from('documents').select('id,number,customer_id,items,customers(name,phone)').eq('type', 'quotation').eq('status', 'accepted')),
    q(sb.from('service_providers').select('name').order('name')),
    q(sb.from('flight_status').select('*')),
  ]);
  const tpls = await loadTemplates().catch(() => ({}));
  const FS = Object.fromEntries(flights.map((x) => [`${x.flight}|${x.flight_date}|${x.section}`, x]));
  const hm = (ts) => String(ts || '').slice(11, 16);
  const flightLine = (it) => {
    const x = FS[`${String(it.flight || '').replace(/\s+/g, '').toUpperCase()}|${it.date}|${it.section}`];
    if (!x || (!x.status && !x.error)) return '';
    if (!x.status) return `<p class="muted">Flight status: ${esc(x.error)}</p>`;
    const t = x.estimated || x.scheduled, late = t && x.planned ? Math.round((new Date(t) - new Date(x.planned)) / 60000) : 0;
    const bad = Math.abs(late) >= 15 || /Cancel|Divert/.test(x.status);
    const bits = [`<b>${esc(x.status.replace(/([a-z])([A-Z])/g, '$1 $2'))}</b>`,
      t ? `${x.estimated ? (it.section === 'arrival' ? 'expected' : 'departs') : 'scheduled'} ${hm(t)}${t.slice(0, 10) !== it.date ? ` on ${fdate(t.slice(0, 10))}` : ''}${Math.abs(late) >= 5 ? ` (${Math.abs(late)} min ${late > 0 ? 'late' : 'early'})` : ''}` : '',
      x.terminal ? `Terminal ${esc(x.terminal)}` : '', x.gate ? `Gate ${esc(x.gate)}` : '', x.belt ? `Belt ${esc(x.belt)}` : '',
      x.checked_at ? `checked ${new Date(x.checked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''].filter(Boolean);
    return `<p class="${bad ? 'neg' : ''}">✈ ${bits.join(' · ')}${x.live ? '' : ' <span class="muted">(schedule data only)</span>'}${x.error ? ` <span class="muted">· ${esc(x.error)}</span>` : ''}</p>`;
  };
  const st = (l) => l.a.status || (unitsOf(l.a).length ? 'assigned' : 'unassigned');
  const lines = docs.flatMap((d) => (d.items || []).map((it, idx) => ({ d, it, idx, a: it.assign || {} })))
    .filter((l) => svcDate(l.it) && (past ? svcDate(l.it) < today() || st(l) === 'completed' : svcDate(l.it) >= today() && st(l) !== 'completed')) // completed services move to Past
    .sort((x, y) => (past ? -1 : 1) * svcDate(x.it).localeCompare(svcDate(y.it)) || timeMin(svcTime(x.it)) - timeMin(svcTime(y.it)));
  const open = lines.filter((l) => st(l) === 'unassigned').length, booked = lines.filter((l) => st(l) === 'booking completed').length;
  const fld = (name, label, val, attrs = '') => `<label>${label}<input name="${name}" value="${esc(val)}" ${attrs}></label>`;
  // u = one vehicle (for that driver's own message); without it the customer's message lists every vehicle
  const tripCtx = (l, u) => {
    const { it, d } = l, c = d.customers || {}, fu = flightUrl(it), us = u ? [u] : unitsOf(l.a), many = us.length > 1, a = us[0] || {};
    return { customer: c.name || '', business: S.name || '', signatory: S.signatory || 'Ayushka Weerasinghe', phone: S.phone || '', driver: us.map((x) => x.driver).filter(Boolean).join(', '), customer_phone: c.phone || '',
      trip_what: lineTitle(it), trip_date: fdate(svcDate(it)), trip_time: svcTime(it) || 'time to be confirmed', trip_guests: String(it.guests ?? ''), trip_vehicle: it.vehicle || '',
      trip_details: it.section === 'colombo' ? String(it.activity || '') : '',
      vehicle_line: many ? '' : [(u && a.type || it.vehicle) && `Vehicle: ${u && a.type || it.vehicle}`, a.vehicle_no].filter(Boolean).join(' ').replace(/^$/, ''),
      // several vehicles: one block each, "Van 9 Seater PI-1788:" then its driver, blocks separated by a blank line
      driver_line: many ? us.map((x) => [`${[x.type, x.vehicle_no].filter(Boolean).join(' ') || 'Vehicle'}:`, x.driver && `Driver: *${x.driver}*${x.driver_phone ? ` (${x.driver_phone})` : ''}`].filter(Boolean).join('\n')).join('\n\n')
        : us.filter((x) => x.driver).map((x) => `Driver: *${x.driver}*${x.driver_phone ? ` (${x.driver_phone})` : ''}`).join('\n'),
      track_line: us.filter((x) => x.track_url).map((x) => `${many ? 'Live location (' + (x.vehicle_no || x.type || 'vehicle') + '): ' : 'Live location: '}${x.track_url}`).join('\n'), flight_line: fu ? `Flight status: ${fu}` : '', trip_note_line: l.a.note ? `Note: ${l.a.note}` : '' };
  };
  const msgBlock = (l, n) => {
    const { d } = l, c = d.customers || {}, ctx = tripCtx(l), us = unitsOf(l.a), has = !!us.length;
    const box = (id, who, tpl, phone, ok, cx = ctx) => !tpls[tpl] ? `<p class="muted">No “${esc(who)}” template yet: add it under Settings → Message templates.</p>`
      : !ok ? `<p class="muted">${who}: assign a vehicle or driver first.</p>`
      : `<h4>${who}</h4><label>Message<textarea id="${id}" rows="8" data-phone="${esc(waNumber(phone))}">${esc(fillMsg(tpls[tpl].whatsapp, cx))}</textarea></label>
         <p class="muted">To: ${waNumber(phone) ? esc(phone) : 'no valid phone saved, choose the contact in WhatsApp'}</p>
         <p><a class="btnlink primary" data-wa="${id}" target="_blank" rel="noopener noreferrer">Open WhatsApp</a> <button type="button" data-copy="${id}">Copy message</button></p>`;
    return `<details class="guide"><summary>WhatsApp messages (customer and driver)</summary>${box(`mc-${n}`, 'To the customer', 'trip_customer', c.phone, has)}${has ? us.map((u, k) => box(`md-${n}-${k}`, us.length > 1 ? `To driver ${k + 1}${u.driver ? ` (${u.driver})` : ''}` : 'To the driver', 'trip_driver', u.driver_phone, true, tripCtx(l, u))).join('') : box(`md-${n}`, 'To the driver', 'trip_driver', '', false)}
      <p class="muted">Drafts only: nothing is sent from here.</p></details>`;
  };
  const ufld = (k, label, val, attrs = '') => `<label>${label}<input data-k="${k}" value="${esc(val)}" ${attrs}></label>`;
  const unitForm = (u, k, tid) => `<fieldset class="unit"><legend>Vehicle <span class="un">${k + 1}</span></legend><div class="grid">
      ${ufld('type', 'Vehicle type', u.type, `list="${tid}" maxlength="60" autocomplete="off"`)}
      ${ufld('provider', 'Provider', u.provider, 'list="plist" maxlength="120" autocomplete="off" placeholder="Own vehicle or a provider"')}
      ${ufld('vehicle_no', 'Vehicle number', u.vehicle_no, 'maxlength="20" autocomplete="off" placeholder="e.g. WP CAB-1234"')}
      ${ufld('driver', 'Driver name', u.driver, 'maxlength="80"')}
      ${ufld('driver_phone', 'Driver phone', u.driver_phone, 'type="tel" maxlength="20"')}
      ${ufld('ref', 'Booking reference', u.ref, 'maxlength="30" autocomplete="off" placeholder="e.g. VAS2792"')}</div>
    ${ufld('track_url', 'Live location link (the driver\'s Google Maps or WhatsApp live-location share link)', u.track_url, 'type="url" maxlength="300" placeholder="https://maps.app.goo.gl/…"')}
    <button type="button" class="mini danger" data-urm>Remove this vehicle</button></fieldset>`;
  const card = (l, n) => {
    const { it, a, d } = l, s = st(l), fu = flightUrl(it), us = unitsOf(a), need = vehicleCount(it), tid = `tl-${n}`;
    const planned = fleetOf(it).flatMap((x) => Array(x.vehicle ? Math.max(1, +x.qty || 1) : 0).fill(x.vehicle));
    const rows = Array.from({ length: Math.max(us.length, need) }, (_, k) => us[k] || { type: need > 1 ? planned[k] || '' : '' });
    const btns = us.map((u, k) => { const tel = String(u.driver_phone || '').replace(/[^\\d+]/g, ''), tag = us.length > 1 ? ` ${k + 1}` : '';
      return `${tel ? `<a class="btnlink" href="tel:${esc(tel)}">Call driver${tag}</a>` : ''} ${u.track_url ? `<a class="btnlink" href="${esc(u.track_url)}" target="_blank" rel="noopener noreferrer">Track vehicle${tag}</a>` : ''}`; }).join(' ');
    return `<div class="card trip">
      <div class="row"><b>${esc(svcTime(it) || 'Time not set')} · ${esc(lineTitle(it))}</b><select class="badge qs s-${s.replace(/ /g, '')}" aria-label="Change status" data-doc="${d.id}" data-idx="${l.idx}" data-key="${esc(lineKey(it))}">${ASTATUS.filter((x) => x !== 'unassigned' || !us.length).map((x) => `<option ${x === s ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
      ${hasPickup(it) ? `<p class="muted">Leave hotel by ${esc(svcTime(it))} · flight at ${esc(it.time || '?')} on ${esc(fdate(it.date))}</p>` : ''}
      <p class="muted">${esc(it.guests)} guests · ${esc(it.vehicle || 'vehicle not chosen')} · <a href="#/customer/${d.customer_id}">${esc(d.customers?.name)}</a> · <a href="#/view/${d.id}">${esc(d.number)}</a></p>
      ${flightLine(it)}
      ${need > 1 ? `<p class="${us.length < need ? 'neg' : 'muted'}">${us.length} of ${need} vehicles assigned</p>` : ''}
      ${us.length ? us.map((u) => `<p>${esc([u.type, u.provider, u.vehicle_no, u.driver, u.driver_phone, u.ref && `Ref ${u.ref}`].filter(Boolean).join(' · '))}</p>`).join('') : '<p><span class="neg">No vehicle assigned yet</span></p>'}${a.note ? `<p class="muted">${esc(a.note)}</p>` : ''}
      <p class="tripbtns">${fu ? `<a class="btnlink" href="${fu}" target="_blank" rel="noopener noreferrer">Track flight ${esc(it.flight)}</a>` : ''}${btns}</p>
      ${msgBlock(l, n)}
      <details class="guide"><summary>${us.length ? 'Change assignment' : need > 1 ? `Assign ${need} vehicles` : 'Assign a vehicle'}</summary>
        <datalist id="${tid}">${fleetOf(it).filter((x) => x.vehicle).map((x) => `<option value="${esc(x.vehicle)}">`).join('')}</datalist>
        <form class="af" data-doc="${d.id}" data-idx="${l.idx}" data-key="${esc(lineKey(it))}" data-tid="${tid}" novalidate>
          <div class="units">${rows.map((u, k) => unitForm(u, k, tid)).join('')}</div>
          <p><button type="button" data-uadd>+ Add another vehicle</button></p>
          <details class="guide"><summary>Paste driver confirmations (Kangaroo Cabs)</summary>
            <label>Paste one or more “Your Chauffer … will pick you shortly” messages<textarea class="paste" rows="6" maxlength="3000"></textarea></label>
            <p><button type="button" data-paste>Fill the vehicles from this text</button> <span class="muted pmsg" role="status"></span></p></details>
          <div class="grid"><label>Status <select name="status">${ASTATUS.map((x) => `<option ${x === s ? 'selected' : ''}>${x}</option>`).join('')}</select></label></div>
          ${fld('note', 'Note', a.note, 'maxlength="200"')}
          <p class="err aerr" role="alert"></p><button class="primary">Save assignment</button></form></details></div>`;
  };
  const days = [...new Set(lines.map((l) => svcDate(l.it)))];
  v.innerHTML = `<div class="row"><h2>Schedule</h2><span>${S.flight_api_key && !past ? '<button type="button" id="fnow">Check the next flight now</button> ' : ''}<a href="#/schedule${past ? '' : '/past'}"><button>${past ? 'Show upcoming' : 'Show past'}</button></a></span></div>
    <p id="fmsg" class="muted" role="status"></p>
    <datalist id="plist"><option value="Own vehicle">${provs.map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist>
    <p class="muted">${lines.length} ${past ? 'past' : 'upcoming'} service${lines.length === 1 ? '' : 's'} from accepted quotations${past ? '' : ` · <span class="${open ? 'neg' : ''}">${open} not assigned</span>${booked ? ` · <span>${booked} booked, vehicle to be assigned</span>` : ''}`}</p>
    ${days.length ? days.map((day) => `<h3 class="day">${esc(fdate(day))}${day === today() ? ' · Today' : ''}</h3>${lines.filter((l) => svcDate(l.it) === day).map((l) => card(l, lines.indexOf(l))).join('')}`).join('')
      : `<p class="muted">Nothing ${past ? 'in the past' : 'coming up'}. Services appear here once a quotation is set to accepted.</p>`}`;
  const syncWa = (ta) => { const a = v.querySelector(`[data-wa="${ta.id}"]`); if (a) a.href = `https://wa.me/${ta.dataset.phone}?text=${encodeURIComponent(ta.value)}`; };
  v.querySelectorAll('textarea[data-phone]').forEach((ta) => { syncWa(ta); ta.addEventListener('input', () => syncWa(ta)); });
  v.addEventListener('click', async (e) => {
    const id = e.target.dataset?.copy; if (!id) return;
    const ta = $('#' + id); ta.select();
    try { await navigator.clipboard.writeText(ta.value); e.target.textContent = 'Copied'; } catch { try { document.execCommand('copy'); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Select and copy'; } }
    setTimeout(() => { e.target.textContent = 'Copy message'; }, 1800);
  });
  // quick status change from the card header
  v.onchange = async (e) => {
    const el = e.target; if (!el.classList.contains('qs')) return;
    const status = el.value, msg = $('#fmsg'); el.disabled = true;
    try {
      const fresh = await q(sb.from('documents').select('items').eq('id', el.dataset.doc).single()), idx = +el.dataset.idx, it = fresh.items[idx];
      if (!it || lineKey(it) !== el.dataset.key) throw new Error('This quotation was changed in the meantime. Reload the page and try again.');
      if (['assigned', 'confirmed', 'on the way'].includes(status) && !unitsOf(it.assign || {}).length) throw new Error('Assign a vehicle or driver first (use “Assign a vehicle” on the card).');
      const { assign: old, ...rest } = it, a = { ...(old || {}), status };
      fresh.items[idx] = status === 'unassigned' && !unitsOf(a).length && !a.note ? rest : { ...rest, assign: a };
      await q(sb.from('documents').update({ items: fresh.items }).eq('id', el.dataset.doc));
      route(true);
    } catch (err) { msg.textContent = err.message; el.disabled = false; el.value = el.querySelector('option[selected]')?.value || el.value; }
  };
  v.onclick = (e) => {
    const f = e.target.closest?.('form.af'); if (!f) return;
    const number = () => f.querySelectorAll('.un').forEach((x, k) => { x.textContent = k + 1; });
    if (e.target.dataset.paste !== undefined) {
      const found = parseChauffeurs(f.querySelector('.paste').value), pm = f.querySelector('.pmsg');
      if (!found.length) { pm.textContent = 'No driver details found in that text.'; return; }
      const free = (fs) => !['provider', 'vehicle_no', 'driver', 'driver_phone', 'ref'].some((k) => fs.querySelector(`[data-k=${k}]`).value.trim());
      for (const u of found) {
        let fs = [...f.querySelectorAll('.unit')].find(free);
        if (!fs) { f.querySelector('.units').insertAdjacentHTML('beforeend', unitForm({}, f.querySelectorAll('.unit').length, f.dataset.tid)); number(); fs = f.querySelector('.unit:last-child'); }
        for (const [k, x] of Object.entries(u)) if (x && (k !== 'type' || !fs.querySelector('[data-k=type]').value)) fs.querySelector(`[data-k=${k}]`).value = x;
      }
      pm.textContent = `Filled ${found.length} vehicle${found.length === 1 ? '' : 's'}. Check them, then press Save assignment.`; f.querySelector('.paste').value = '';
    } else if (e.target.dataset.uadd !== undefined) { f.querySelector('.units').insertAdjacentHTML('beforeend', unitForm({}, f.querySelectorAll('.unit').length, f.dataset.tid)); number(); }
    else if (e.target.dataset.urm !== undefined) { e.target.closest('.unit').remove(); number(); }
  };
  if ($('#fnow')) $('#fnow').onclick = async (e) => {
    const b = e.currentTarget, msg = $('#fmsg'); b.disabled = true;
    try {
      const r = await q(sb.rpc('flight_refresh', { queue: true }));
      if (r === 'no-key') { msg.textContent = 'No flight API key is saved in Settings.'; b.disabled = false; return; }
      if (r === 'none') { msg.textContent = 'No flight in the next 24 hours needs a check.'; b.disabled = false; return; }
      msg.textContent = 'Asking the flight service…';
      await new Promise((res) => setTimeout(res, 8000));
      await q(sb.rpc('flight_refresh', { queue: false }));
      route(true);
    } catch (err) { msg.textContent = `Could not check: ${err.message}`; b.disabled = false; }
  };
  v.onsubmit = async (e) => {
    const f = e.target; if (!f.classList.contains('af')) return;
    e.preventDefault();
    const err = f.querySelector('.aerr'); err.textContent = '';
    const units = [...f.querySelectorAll('.unit')].map((fs) => Object.fromEntries(['type', 'provider', 'vehicle_no', 'driver', 'driver_phone', 'ref', 'track_url'].map((k) => [k, fs.querySelector(`[data-k=${k}]`).value.trim().replace(/\s+/g, ' ')])))
      .filter((u) => u.provider || u.vehicle_no || u.driver || u.driver_phone || u.ref || u.track_url);
    for (const [k, u] of units.entries()) {
      const who = units.length > 1 ? `Vehicle ${k + 1}: ` : '';
      if (u.driver_phone && !/^[0-9+ ]{7,20}$/.test(u.driver_phone)) return (err.textContent = `${who}the driver phone must be 7 to 20 characters: digits, + and spaces.`);
      if (u.track_url && !/^https:\/\/[^\s]+$/.test(u.track_url)) return (err.textContent = `${who}the live location link must start with https://`);
    }
    const filled = units.some((u) => u.provider || u.vehicle_no || u.driver || u.driver_phone);
    const a = { provider: '', vehicle_no: '', driver: '', driver_phone: '', track_url: '', ...(units[0] || {}), status: f.status.value, note: f.note.value.trim().replace(/\s+/g, ' ') };
    if (units.length > 1) a.more = units.slice(1);
    if (['unassigned', 'booking completed'].includes(a.status) && filled) a.status = 'assigned'; // a vehicle was entered
    if (['assigned', 'confirmed', 'on the way'].includes(a.status) && !filled) return (err.textContent = 'Enter the provider, vehicle number or driver first.');
    try {
      const fresh = await q(sb.from('documents').select('items').eq('id', f.dataset.doc).single()), idx = +f.dataset.idx;
      if (!fresh.items[idx] || lineKey(fresh.items[idx]) !== f.dataset.key) return (err.textContent = 'This quotation was changed in the meantime. Reload the page and try again.');
      const empty = !units.length && !a.note && a.status === 'unassigned';
      const { assign: _old, ...rest } = fresh.items[idx];
      fresh.items[idx] = empty ? rest : { ...rest, assign: a };
      await q(sb.from('documents').update({ items: fresh.items }).eq('id', f.dataset.doc));
      route(true);
    } catch (e2) { err.textContent = e2.message; }
  };
}


/* ---------- reports ---------- */
// "We owe providers": each accepted quotation line's cost (actual if entered, else estimated) is shared between the vehicles
// assigned to it and charged to each vehicle's provider; payments we made are recorded in provider_payments.
const provKey = (n) => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
const isOwn = (k) => ['own', 'own vehicle', 'own vehicles', 'shammi travels', 'shammi'].includes(k);
async function reports(v) {
  let docs, pays, scope = 'all'; const opened = new Set();
  const load = async () => {
    [docs, pays] = await Promise.all([
      q(sb.from('documents').select('id,type,number,status,total,issue_date,due_date,customer_id,data,items,customers(name)').in('type', ['invoice', 'quotation'])),
      q(sb.from('provider_payments').select('*').order('paid_on', { ascending: false }).order('created_at', { ascending: false })),
    ]);
  };
  const sum = (a, f = (x) => x) => r2(a.reduce((s, x) => s + f(x), 0));
  const draw = () => {
    const t = today();
    // ---- customers owe us (unpaid invoice instalments)
    const inv = docs.filter((d) => d.type === 'invoice' && d.status !== 'cancelled');
    const rec = inv.flatMap((d) => schedule(d).map((x) => ({ ...x, d })));
    const unpaid = rec.filter((x) => !x.paid && x.amount > 0);
    const byCust = new Map();
    for (const x of unpaid) { if (!byCust.has(x.d.customer_id)) byCust.set(x.d.customer_id, { id: x.d.customer_id, name: x.d.customers?.name || '—', rows: [] }); byCust.get(x.d.customer_id).rows.push(x); }
    const custs = [...byCust.values()].map((c) => ({ ...c, owed: sum(c.rows, (x) => x.amount), over: sum(c.rows.filter((x) => x.due && x.due < t), (x) => x.amount) })).sort((a, b) => b.owed - a.owed);
    const receivable = sum(custs, (c) => c.owed), invoiced = sum(inv, (d) => Number(d.total)), collected = sum(rec.filter((x) => x.paid), (x) => x.amount);
    // ---- we owe providers
    const groups = new Map(), unas = { n: 0, cost: 0 };
    const grp = (name) => { const k = provKey(name); if (!groups.has(k)) groups.set(k, { key: k, name: String(name).trim().replace(/\s+/g, ' '), lines: [], pays: [], cost: 0, noCost: 0, est: 0 }); return groups.get(k); };
    for (const d of docs.filter((x) => x.type === 'quotation' && x.status === 'accepted')) for (const it of d.items || []) {
      if (it.assign?.status === 'cancelled') continue;
      if (scope === 'done' && !((svcDate(it) || '9') < t || it.assign?.status === 'completed')) continue;
      const act = lineVal(it, 'actual_cost'), c = act ?? lineVal(it, 'cost'), us = unitsOf(it.assign || {});
      if (!us.length) { unas.n++; unas.cost += c || 0; continue; }
      for (const u of us) {
        const name = u.provider || '(provider not entered)';
        if (isOwn(provKey(name))) continue;
        const g = grp(name), share = c === null ? 0 : r2(c / us.length);
        g.lines.push({ d, it, share, actual: act !== null, has: c !== null }); g.cost = r2(g.cost + share);
        if (c === null) g.noCost++; else if (act === null) g.est++;
      }
    }
    for (const p of pays) grp(p.provider).pays.push(p);
    const provs = [...groups.values()].map((g) => ({ ...g, paid: sum(g.pays, (p) => Number(p.amount)), })).map((g) => ({ ...g, owed: r2(g.cost - g.paid) })).sort((a, b) => b.owed - a.owed);
    const payable = sum(provs.filter((g) => g.owed > 0), (g) => g.owed), costAll = sum(provs, (g) => g.cost), paidAll = sum(provs, (g) => g.paid);
    const provCard = (g) => `<div class="card"><div class="row"><b>${esc(g.name)}</b><b class="${g.owed > 0.005 ? 'neg' : ''}">${g.owed > 0.005 ? 'We owe ' + money(g.owed) : g.owed < -0.005 ? 'Overpaid ' + money(-g.owed) : 'Settled'}</b></div>
      <p class="muted">${g.lines.length} vehicle${g.lines.length === 1 ? '' : 's'} · cost ${money(g.cost)} · paid ${money(g.paid)}${g.est ? ` · ${g.est} line${g.est === 1 ? '' : 's'} still on estimated cost` : ''}${g.noCost ? ` · <span class="neg">${g.noCost} without any cost entered</span>` : ''}</p>
      <details class="guide" data-k="${esc(g.key)}" ${opened.has(g.key) ? 'open' : ''}><summary>Services, payments and record a payment</summary>
        ${g.lines.length ? `<div class="tablewrap"><table><thead><tr><th>Date</th><th>Service</th><th>Quotation</th><th class="num">Cost</th><th>Basis</th></tr></thead><tbody>${g.lines.sort((a, b) => String(svcDate(a.it)).localeCompare(svcDate(b.it))).map((l) => `<tr><td>${esc(fdate(svcDate(l.it)))}</td><td>${esc(lineTitle(l.it))}</td><td><a href="#/view/${l.d.id}">${esc(l.d.number)}</a></td><td class="num">${l.has ? money(l.share) : '—'}</td><td>${l.has ? (l.actual ? 'actual' : 'estimated') : 'not entered'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No services in this view.</p>'}
        <h4>Payments to ${esc(g.name)}</h4>
        ${g.pays.length ? `<div class="tablewrap"><table><thead><tr><th>Date</th><th>Reference / note</th><th class="num">Amount</th><th></th></tr></thead><tbody>${g.pays.map((p) => `<tr><td>${esc(fdate(p.paid_on))}</td><td>${esc(p.ref)}</td><td class="num">${money(p.amount)}</td><td><button type="button" class="mini danger" data-delpay="${esc(p.id)}" data-k="${esc(g.key)}" aria-label="Delete payment">Delete</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No payments recorded yet.</p>'}
        <form class="pf" data-prov="${esc(g.name)}" data-k="${esc(g.key)}" novalidate><div class="grid">
          <label>Date paid<input type="date" name="paid_on" value="${t}" min="${DMIN}" max="${DMAX}"></label>
          <label>Amount paid<input name="amount" inputmode="decimal" autocomplete="off" maxlength="15" value="${g.owed > 0.005 ? esc(fmtNum(g.owed)) : ''}"></label>
          <label>Reference / note<input name="ref" maxlength="120" placeholder="e.g. bank transfer ref"></label></div>
          <p class="err perr" role="alert"></p><button class="primary">Record payment</button></form></details></div>`;
    v.innerHTML = `<div class="row"><h2>Reports</h2><button type="button" id="xl">Download Excel</button></div>
      <div class="grid">${statCard('Customers owe us', money(receivable), `<span class="muted">${custs.length} customer${custs.length === 1 ? '' : 's'}</span>`)}${statCard('We owe providers', money(payable), `<span class="muted">${provs.filter((g) => g.owed > 0.005).length} provider${provs.filter((g) => g.owed > 0.005).length === 1 ? '' : 's'}</span>`, payable > 0)}${statCard('Net position', money(receivable - payable), '<span class="muted">customers owe us − we owe providers</span>', receivable - payable < 0)}${statCard('Invoiced', money(invoiced), `<span class="muted">collected ${money(collected)}</span>`)}</div>
      <p class="muted">More: <a href="#/profit">Cost vs Profit</a> (estimated and actual profit per quotation) · <a href="#/schedule">Schedule</a> · <a href="#/providers">Service Providers</a> (rates)</p>

      <div class="row"><h3 id="owe">Money we owe service providers</h3><label class="muted">Count <select id="scope"><option value="all" ${scope === 'all' ? 'selected' : ''}>all accepted services</option><option value="done" ${scope === 'done' ? 'selected' : ''}>only services done (past or completed)</option></select></label></div>
      <p class="muted">Each service's cost (actual if entered, otherwise estimated) is shared between its assigned vehicles and charged to each vehicle's provider (costs come from Cost vs Profit, vehicles and providers from the Schedule). “Own vehicle” is not counted. Total cost ${money(costAll)}, paid ${money(paidAll)}.${unas.n ? ` <span class="neg">${unas.n} service${unas.n === 1 ? '' : 's'} (cost ${money(unas.cost)}) ${unas.n === 1 ? 'has' : 'have'} no vehicle assigned yet, so no provider is charged.</span>` : ''}</p>
      ${provs.length ? provs.map(provCard).join('') : '<div class="card"><p class="muted">Nothing yet. Assign vehicles on the Schedule page (with the provider) and enter costs on Cost vs Profit.</p></div>'}

      <h3 id="due">Money customers owe us</h3>
      ${custs.length ? `<div class="card tablewrap"><table><thead><tr><th>Customer</th><th>Invoice</th><th>Payment</th><th>Due</th><th class="num">Amount</th></tr></thead><tbody>${custs.map((c) => `<tr><td colspan="4"><b><a href="#/customer/${esc(c.id)}">${esc(c.name)}</a></b>${c.over ? ` <span class="neg">· ${money(c.over)} overdue</span>` : ''}</td><td class="num"><b>${money(c.owed)}</b></td></tr>${c.rows.sort((a, b) => String(a.due).localeCompare(b.due)).map((x) => `<tr><td></td><td><a href="#/view/${x.d.id}">${esc(x.d.number)}</a></td><td>${esc(x.label)}</td><td class="${x.due && x.due < t ? 'neg' : ''}">${x.due ? esc(fdate(x.due)) + (x.due < t ? ' (overdue)' : '') : '—'}</td><td class="num">${money(x.amount)}</td></tr>`).join('')}`).join('')}</tbody></table></div>` : '<div class="card"><p class="muted">No unpaid invoices.</p></div>'}`;
    $('#xl').onclick = (e) => downloadXlsx(e.currentTarget, 'Accounts report', {
      'Provider balances': [['Provider', 'Cost (Rs)', 'Paid (Rs)', 'We owe (Rs)'], ...provs.map((g) => [g.name, g.cost, g.paid, g.owed])],
      'Provider costs': [['Provider', 'Service date', 'Service', 'Quotation', 'Customer', 'Cost share (Rs)', 'Basis'], ...provs.flatMap((g) => g.lines.map((l) => [g.name, svcDate(l.it) || '', lineTitle(l.it), l.d.number, l.d.customers?.name || '', l.has ? l.share : null, l.has ? (l.actual ? 'actual' : 'estimated') : 'not entered']))],
      'Provider payments': [['Provider', 'Date', 'Reference / note', 'Amount (Rs)'], ...provs.flatMap((g) => g.pays.map((p) => [g.name, p.paid_on, p.ref || '', Number(p.amount)]))],
      Invoices: [['Invoice', 'Customer', 'Invoice date', 'Due date', 'Status', 'Total (Rs)', 'Paid (Rs)', 'Balance (Rs)'], ...docs.filter((d) => d.type === 'invoice').map((d) => { const paid = paidOf(d), live = d.status !== 'cancelled'; return [d.number, d.customers?.name || '', d.issue_date, d.due_date || '', d.status, r2(Number(d.total)), paid, live ? r2(Number(d.total) - paid) : 0]; })],
      'Customer instalments owed': [['Customer', 'Invoice', 'Payment', 'Due', 'Amount (Rs)', 'Overdue'], ...custs.flatMap((c) => c.rows.map((x) => [c.name, x.d.number, x.label, x.due || '', x.amount, x.due && x.due < t ? 'yes' : '']))],
    });
    v.onchange = (e) => { if (e.target.id === 'scope') { scope = e.target.value; draw(); } };
    v.oninput = (e) => { if (e.target.closest?.('form.pf') && e.target.name === 'amount') liveMoney(e.target); };
    v.onclick = async (e) => {
      const id = e.target.dataset?.delpay; if (!id) return;
      if (!confirm('Delete this payment record?')) return;
      try { await q(sb.from('provider_payments').delete().eq('id', id)); opened.add(e.target.dataset.k); await load(); draw(); } catch (err) { alert(err.message); }
    };
    v.onsubmit = async (e) => {
      const f = e.target; if (!f.classList?.contains('pf')) return;
      e.preventDefault();
      const err = f.querySelector('.perr'), amount = parseNum(f.amount.value), paid_on = f.paid_on.value;
      if (!paid_on || paid_on < DMIN || paid_on > DMAX) return (err.textContent = 'Choose the date paid.');
      if (!(amount > 0) || amount > MAXAMT) return (err.textContent = 'Enter an amount greater than 0.');
      try { await q(sb.from('provider_payments').insert({ provider: f.dataset.prov, paid_on, amount, ref: f.ref.value.trim() || null })); opened.add(f.dataset.k); await load(); draw(); } catch (e2) { err.textContent = e2.message; }
    };
  };
  await load(); draw();
}

/* ---------- one customer: everything for them ---------- */
async function customer(v, id) {
  const [c, docs] = await Promise.all([
    q(sb.from('customers').select('*').eq('id', id).single()),
    q(sb.from('documents').select('id,type,number,status,total,issue_date,customer_id,data').eq('customer_id', id).order('issue_date', { ascending: false })),
  ]);
  const by = (t) => docs.filter((d) => d.type === t);
  const sum = (a) => a.reduce((s, d) => s + Number(d.total), 0);
  const inv = by('invoice');
  const liveInv = inv.filter((d) => d.status !== 'cancelled');
  const paidAmt = liveInv.reduce((s, d) => s + paidOf(d), 0), owedAmt = liveInv.reduce((s, d) => s + Number(d.total) - paidOf(d), 0);
  const block = (t, title) => `<div class="card"><div class="row"><h3>${title} (${by(t).length})</h3><a href="#/edit/${t}/-/${id}"><button class="primary">New ${LABEL[t].toLowerCase()}</button></a></div>${table(by(t), true)}</div>`;
  v.innerHTML = `<div class="row"><h2>${esc(c.name)}</h2><a href="#/customers"><button>All customers</button></a></div>
    <div class="card"><span class="muted">${esc([c.phone, c.email, c.address].filter(Boolean).join(' · ')) || 'No contact details'}</span>
      <details class="guide"><summary>Edit customer details</summary>
        <form id="cedit" class="grid">
          <label>Name <input name="name" required maxlength="120" value="${esc(c.name)}"></label><label>Phone <input name="phone" type="tel" pattern="[0-9+ ]{7,20}" maxlength="20" title="7 to 20 characters: digits, + and spaces" value="${esc(c.phone)}"></label>
          <label>Email <input name="email" type="email" maxlength="120" value="${esc(c.email)}"></label><label>Address <input name="address" maxlength="200" value="${esc(c.address)}"></label>
          <p id="ceerr" class="err" role="alert" style="grid-column:1/-1"></p>
          <div><button class="primary">Save details</button></div></form>
        <p class="muted">The new details show on all of this customer's quotations, invoices and agreements.</p></details></div>
    <div class="card row"><label style="margin:0">Billing currency <select id="ccur"><option value="LKR" ${curOf(c) === 'LKR' ? 'selected' : ''}>Rs (LKR)</option><option value="USD" ${curOf(c) === 'USD' ? 'selected' : ''}>US$ (USD)</option></select></label>
      <span class="muted" id="cok">${curOf(c) === 'USD' ? 'Documents for this customer show US$, converted from Rs at the CBSL rate of the 15th of the document month. Totals here stay in Rs.' : 'Documents show Rs.'}</span></div>
    <div class="grid"><div class="card stat"><span class="muted">Paid</span><b>${money(paidAmt)}</b></div><div class="card stat"><span class="muted">Outstanding</span><b>${money(owedAmt)}</b></div></div>
    ${block('invoice', 'Invoices')}${block('quotation', 'Quotations')}${block('agreement', 'Agreements')}`;
  $('#cedit').onsubmit = async (e) => {
    e.preventDefault();
    const row = Object.fromEntries([...new FormData(e.target)].map(([k, x]) => [k, String(x).trim().replace(/\s+/g, ' ')]));
    if (!row.name) { $('#ceerr').textContent = 'Enter the customer name.'; return; }
    try {
      const others = await q(sb.from('customers').select('id,name').neq('id', id));
      if (others.some((o) => o.name.toLowerCase() === row.name.toLowerCase())) { $('#ceerr').textContent = `A customer named “${row.name}” already exists.`; return; }
      await q(sb.from('customers').update(row).eq('id', id)); route(true);
    } catch (err) { $('#ceerr').textContent = err.message; }
  };
  $('#ccur').onchange = async (e) => {
    try { await q(sb.from('customers').update({ currency: e.target.value }).eq('id', id)); route(true); } catch (err) { alert(err.message); }
  };
}

/* ---------- customers ---------- */
async function customers(v) {
  const rows = await q(sb.from('customers').select('*').order('name'));
  v.innerHTML = `<h2>Customers</h2>
    <form id="cf" class="card grid">
      <label>Name <input name="name" required maxlength="120"></label><label>Phone <input name="phone" type="tel" pattern="[0-9+ ]{7,20}" maxlength="20" title="7 to 20 characters: digits, + and spaces"></label>
      <label>Email <input name="email" type="email" maxlength="120"></label><label>Address <input name="address" maxlength="200"></label>
      <label>Billing currency <select name="currency"><option value="LKR">Rs (LKR)</option><option value="USD">US$ (USD)</option></select></label>
      <p id="cerr" class="err" role="alert" style="grid-column:1/-1"></p>
      <div><button class="primary">Add customer</button></div></form>
    <div class="card tablewrap"><table><thead><tr><th>Name</th><th>Phone</th><th>Email</th><th>Currency</th><th></th></tr></thead><tbody>${rows.map((c) =>
      `<tr><td><a href="#/customer/${c.id}">${esc(c.name)}</a><br><span class="muted">${esc(c.address)}</span></td><td>${esc(c.phone)}</td><td>${esc(c.email)}</td><td>${curOf(c)}</td><td><button class="danger" data-del="${c.id}">Delete</button></td></tr>`).join('')}</tbody></table></div>`;
  $('#cf').onsubmit = async (e) => {
    e.preventDefault();
    const row = Object.fromEntries([...new FormData(e.target)].map(([k, x]) => [k, String(x).trim().replace(/\s+/g, ' ')]));
    if (!row.name) { $('#cerr').textContent = 'Enter the customer name.'; return; }
    if (rows.some((c) => c.name.toLowerCase() === row.name.toLowerCase())) { $('#cerr').textContent = `A customer named “${row.name}” already exists.`; return; }
    try { await q(sb.from('customers').insert(row)); route(true); } catch (err) { alert(err.message); }
  };
  v.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    if (!confirm('Delete this customer?')) return;
    try { await q(sb.from('customers').delete().eq('id', b.dataset.del)); route(true); } catch (err) { alert('Cannot delete: this customer has documents.'); }
  });
}

/* ---------- create / edit ---------- */
// Rates are per vehicle/run, not per passenger (see terms), so no quantity multiplier.
const calc = (items) => ({ total: items.reduce((s, i) => s + (+i.rate || 0), 0) });

async function nextInsert(row) {
  const { count } = await sb.from('documents').select('*', { count: 'exact', head: true }).eq('type', row.type);
  for (let n = (count || 0) + 1, i = 0; i < 20; i++, n++) {
    const number = `${PREFIX[row.type]}-${new Date().getFullYear()}-${String(n).padStart(4, '0')}`;
    const r = await sb.from('documents').insert({ ...row, number }).select('id').single();
    if (!r.error) return r.data.id;
    if (r.error.code !== '23505') throw r.error; // 23505 = number taken, try the next one
  }
  throw new Error('Could not allocate a document number');
}

async function edit(v, type, id, cid, qid) {
  if (id === '-') id = undefined; // '-' = new document (lets the 4th segment carry a customer id)
  const UUID = /^[0-9a-f-]{36}$/;
  const [custs, existing] = await Promise.all([
    q(sb.from('customers').select('id,name,currency').order('name')),
    id ? q(sb.from('documents').select('*').eq('id', id).single()) : null,
  ]);
  // agreements are built from accepted quotations (plus the one already linked / passed in the URL)
  const linkIds = [existing?.data?.quotation_id, qid].filter((x) => x && UUID.test(x));
  const quotes = type === 'agreement' || existing?.type === 'agreement'
    ? await q(sb.from('documents').select('id,number,customer_id,total,items,data,status').eq('type', 'quotation').or(['status.eq.accepted', ...linkIds.map((x) => `id.eq.${x}`)].join(',')))
    : [];
  const d = existing || { type, customer_id: cid, status: 'draft', issue_date: today(), items: [newItem()], tax_rate: 0, data: type === 'agreement' ? { terms: S.terms } : {}, notes: '' };
  type = d.type;
  const f = d.data || {};
  const agr = type === 'agreement';
  const field = (k, label, t = 'text') => `<label>${label}<input name="${k}" type="${t}" ${t === 'date' ? `min="${DMIN}" max="${DMAX}"` : 'maxlength="200"'} value="${esc(t === 'date' ? String(f[k] ?? '').slice(0, 10) : f[k])}"></label>`;
  v.innerHTML = `<h2>${id ? 'Edit' : 'New'} ${LABEL[type].toLowerCase()}${id ? ' ' + esc(d.number) : ''}</h2>
  <form id="ef" class="card">
    ${custs.length ? '' : '<p class="err">Add a customer first (Customers tab).</p>'}
    <div class="grid">
      <label>Customer <select name="customer_id" required><option value="">Select…</option>${custs.map((c) => `<option value="${c.id}" ${c.id === d.customer_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label>Date <input name="issue_date" type="date" min="${DMIN}" max="${DMAX}" value="${esc(d.issue_date)}" required></label>
      ${agr ? '' : `<label>${LABEL[type]} type <select name="kind">${Object.entries(KINDS).map(([k, n]) => `<option value="${k}" ${k === kindOf(d) ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`}
      ${type === 'agreement' ? '' : `<label>${type === 'invoice' ? 'Due date' : 'Valid until'} <input name="due_date" type="date" min="${DMIN}" max="${DMAX}" value="${esc(d.due_date)}" ${type === 'invoice' ? 'required' : ''}></label>`}
      <label>Status <select name="status">${STATUS[type].map((s) => `<option ${s === d.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    </div>
    ${agr ? `<label>Based on accepted quotation <select name="quotation_id" id="qsel"></select></label>
      <div class="grid">${field('company', 'Client organisation (e.g. Curtin University)')}${field('service', 'Service (e.g. airport transfer, tour)')}<label>Vehicle(s) (e.g. 4 × Van 9 Seater + 2 × Bus 45 Seater Coach)<input name="vehicle" list="avl" maxlength="200" autocomplete="off" value="${esc(f.vehicle)}"><datalist id="avl">${VEHICLES.map((o) => `<option value="${esc(o)}">`).join('')}</datalist></label>${field('pickup', 'Pick-up location')}${field('dropoff', 'Drop-off location')}${field('start', 'Start date', 'date')}${field('end', 'End date', 'date')}
      <label>Agreed total (${CONFIG.CURRENCY})<input name="rate" id="rate" inputmode="decimal" autocomplete="off" placeholder="0.00" maxlength="15" value="${d.total ? esc(fmtNum(d.total)) : ''}"></label>${field('deposit', 'Deposit')}</div>
      <label>Terms & conditions<textarea name="terms" rows="14" required maxlength="20000">${esc(f.terms)}</textarea></label>
      <button type="button" id="resetTerms">Load standard terms</button>
      ${termsGuide}`
    : `<h3>Items</h3><div id="items"></div><button type="button" id="add">+ Add line</button>
      <p id="totals" class="num"></p>
      ${type === 'invoice' ? `<h3>Payment plan</h3>
      <label>Payment <select id="pmode"><option value="full">Full payment (100%)</option><option value="split">Split payment (instalments)</option></select></label>
      <div id="pwrap" hidden>
        <p class="muted">Presets: <button type="button" data-preset="50,50">50% / 50%</button> <button type="button" data-preset="30,70">30% / 70%</button> <button type="button" data-preset="40,30,30">40% / 30% / 30%</button></p>
        <div id="pays"></div>
        <button type="button" id="padd">+ Add instalment</button>
        <p id="psum" class="num"></p>
        <p class="muted">Amounts are worked out from the invoice total. The invoice due date becomes the last instalment's date. Paid instalments are locked.</p>
      </div>` : ''}`}
    <label>Notes <textarea name="notes" maxlength="1000">${esc(d.notes)}</textarea></label>
    <p id="ferr" class="err" role="alert"></p>
    <button class="primary">Save</button> <a href="#/list/${type}"><button type="button">Close</button></a> <span id="fok" class="muted" role="status"></span> <a id="fview" href="#/view/${id || ''}" ${id ? '' : 'hidden'}>View document</a>
  </form>`;

  const items = d.items.length ? d.items : [newItem()];
  let kind = kindOf(d);
  const fit = () => items.forEach((i) => { if (!KIND_SECTIONS[kind].includes(i.section)) i.section = KIND_SECTIONS[kind][0]; });
  fit();
  items.forEach((i) => { i.fleet = fleetOf(i).map((x) => ({ vehicle: x.vehicle, qty: x.qty })); });
  // amounts are typed in the customer's billing currency (Rs or US$) and stored in Rs (rate), with the typed US$ kept in rate_usd and the rate used in data.fx
  const custEl = () => document.querySelector('[name=customer_id]'), issueEl = () => document.querySelector('[name=issue_date]');
  const curNow = () => curOf(custs.find((c) => c.id === custEl()?.value));
  const fxNow = () => (d.data?.fx?.rate > 0 && String(issueEl()?.value).slice(0, 7) === String(d.issue_date).slice(0, 7) ? d.data.fx : fxFor(S.usd_rates, issueEl()?.value));
  let ecur = curNow();
  const emoney = (n, min) => (ecur === 'USD' ? usdFmt(n, min) : money(n, min));
  if (ecur === 'USD') { const x = fxNow(); items.forEach((i) => { i.rate = i.rate_usd > 0 ? +i.rate_usd : x && i.rate ? r2(i.rate / x.rate) : i.rate; }); }
  // ---- invoice payment plan: full payment, or split into percentage instalments
  let pay = (f.payments && f.payments.length) ? f.payments.map((x) => ({ ...x })) : [{ label: 'Full payment', percent: 100, due: d.due_date || '', paid: false, paidDate: '' }];
  let mode = pay.length > 1 ? 'split' : 'full';
  const dueEl = () => document.querySelector('[name=due_date]');
  const lastDue = () => pay.map((p) => p.due).filter(Boolean).sort().at(-1) || '';
  function payAmounts() {
    if (type !== 'invoice') return;
    schedule({ total: calc(items).total, status: 'draft', data: { payments: pay } }).forEach((r, i) => { const el = document.querySelector(`[data-amt="${i}"]`); if (el) el.textContent = emoney(r.amount); });
    const sum = pay.reduce((s, p) => s + (+p.percent || 0), 0), ok = Math.abs(sum - 100) < 0.005, ps = $('#psum');
    if (ps) { ps.textContent = `Total ${r2(sum)}% ${ok ? '✓' : '— must add up to 100%'}`; ps.className = 'num' + (ok ? '' : ' neg'); }
  }
  function payPaint() {
    if (type !== 'invoice') return;
    $('#pwrap').hidden = mode !== 'split'; $('#pmode').value = mode;
    $('#pays').innerHTML = pay.map((p, i) => `<div class="payrow">
      <label>Description<input data-p="${i}" data-k="label" maxlength="60" value="${esc(p.label)}" ${p.paid ? 'disabled' : ''}></label>
      <label>%<input data-p="${i}" data-k="percent" inputmode="decimal" autocomplete="off" maxlength="6" value="${esc(p.percent)}" ${p.paid ? 'disabled' : ''}></label>
      <label>Due date<input type="date" data-p="${i}" data-k="due" min="${DMIN}" max="${DMAX}" value="${esc(p.due)}" ${p.paid ? 'disabled' : ''}></label>
      <span class="amt" data-amt="${i}"></span>
      ${p.paid ? '<span class="muted">Paid</span>' : `<button type="button" class="danger" data-prm="${i}" aria-label="Remove instalment">✕</button>`}</div>`).join('');
    const de = dueEl();
    if (mode === 'split') { de.value = lastDue(); de.disabled = true; } else de.disabled = false;
    payAmounts();
  }
  const totals = () => { if (!agr) $('#totals').innerHTML = `<b>Total ${emoney(calc(items).total)}</b>`; payAmounts(); };
  const paint = () => {
    const inp = (i, k, label, t = 'text', extra = '') => k === 'rate'
      ? `<label>${label}<input data-i="${i}" data-k="rate" inputmode="decimal" autocomplete="off" placeholder="0.00" maxlength="15" value="${items[i].rate ? esc(fmtNum(items[i].rate)) : ''}"></label>`
      : `<label>${label}<input data-i="${i}" data-k="${k}" type="${t}" ${t === 'date' ? `min="${DMIN}" max="${DMAX}"` : k === 'guests' ? 'min="1" max="500" step="1"' : t === 'text' ? 'maxlength="200"' : ''} value="${esc(items[i][k])}"></label>`;
    const veh = (i, it) => `<div class="wide fleet"><span class="muted">Vehicles</span>${it.fleet.map((x, j) => `<div class="frow"><label>Vehicle${vehicleSelect(`data-i="${i}" data-j="${j}" data-fk="vehicle"`, x.vehicle)}</label><label>Qty<input data-i="${i}" data-j="${j}" data-fk="qty" type="number" min="1" max="50" step="1" value="${esc(x.qty)}"></label>${it.fleet.length > 1 ? `<button type="button" class="danger" data-frm="${i}.${j}" aria-label="Remove vehicle">✕</button>` : '<span></span>'}</div>`).join('')}<button type="button" class="mini" data-fadd="${i}">+ Add another vehicle type</button></div>`;
    const typeSel = (i, it) => KIND_SECTIONS[kind].length > 1 ? `<label>Type<select data-i="${i}" data-k="section">${KIND_SECTIONS[kind].map((k) => `<option value="${k}" ${k === it.section ? 'selected' : ''}>${SECTIONS[k]}</option>`).join('')}</select></label>` : '';
    $('#items').innerHTML = items.map((it, i) => `<div class="item">${typeSel(i, it)}${it.section === 'colombo'
      ? `${inp(i, 'date', 'Date', 'date')}${inp(i, 'time', 'Time (e.g. 9:00am)')}${inp(i, 'guests', 'Guests', 'number', 'min="0"')}${inp(i, 'rate', `Rate (${ecur === 'USD' ? 'US$' : 'Rs'})`, 'number', 'min="0" step="0.01"')}${veh(i, it)}
      <label class="wide">Activity (one per line)<textarea data-i="${i}" data-k="activity" rows="3" maxlength="600">${esc(it.activity || [it.pickup, it.dropoff].filter(Boolean).join(' → '))}</textarea></label>
      <label class="wide">Comments / extra charges<input data-i="${i}" data-k="comments" maxlength="300" value="${esc(it.comments)}"></label>`
      : `${inp(i, 'flight', 'Flight')}${inp(i, 'airline', 'Airline')}${inp(i, 'date', 'Date', 'date')}${inp(i, 'time', it.section === 'departure' ? 'Flight time' : 'Time', 'time')}${it.section === 'departure' ? `${inp(i, 'pickup_date', 'Leave hotel: date', 'date')}${inp(i, 'pickup_time', 'Leave hotel by', 'time')}` : ''}${inp(i, 'guests', 'Guests', 'number', 'min="0"')}${inp(i, 'rate', `Rate (${ecur === 'USD' ? 'US$' : 'Rs'})`, 'number', 'min="0" step="0.01"')}${veh(i, it)}`}
      <button type="button" class="danger" data-rm="${i}" aria-label="Remove line">✕</button></div>`).join('');
    totals();
  };
  if (!agr) {
    paint();
    custEl().addEventListener('change', () => {
      const n = curNow(); if (n === ecur) return;
      const x = fxNow();
      if (!x) alert('This month has no USD rate yet, so the typed amounts are kept as they are. Add the rate in Settings, then check the amounts.');
      else items.forEach((i) => { i.rate = n === 'USD' ? r2((+i.rate || 0) / x.rate) : r2((+i.rate || 0) * x.rate); });
      ecur = n; paint();
    });
    $('#items').oninput = (e) => { const t = e.target; if (!t.dataset.i) return; if (t.dataset.fk) { items[t.dataset.i].fleet[t.dataset.j][t.dataset.fk] = t.value; return; } if (t.dataset.k === 'rate') { liveMoney(t); items[t.dataset.i].rate = parseNum(t.value); } else items[t.dataset.i][t.dataset.k] = t.value; if (t.dataset.k === 'section') paint(); else totals(); };
    $('#items').onclick = (e) => { const t = e.target; if (t.dataset.fadd !== undefined) { items[t.dataset.fadd].fleet.push({ vehicle: '', qty: 1 }); return paint(); } if (t.dataset.frm) { const [i, j] = t.dataset.frm.split('.'); items[i].fleet.splice(+j, 1); return paint(); } if (e.target.dataset.rm !== undefined) { items.splice(e.target.dataset.rm, 1); if (!items.length) items.push(newItem()); paint(); } };
    $('#add').onclick = () => { items.push(newItem(items.at(-1)?.section || KIND_SECTIONS[kind][0])); paint(); };
    document.querySelector('[name=kind]').onchange = (e) => { kind = e.target.value; fit(); paint(); };
  }
  if (type === 'invoice') {
    const blank = (label, percent, due) => ({ label, percent, due, paid: false, paidDate: '' });
    $('#pmode').onchange = (e) => {
      if (e.target.value === 'full' && pay.some((p) => p.paid) && pay.length > 1) { e.target.value = 'split'; return alert('Some instalments are already paid, so this invoice cannot go back to a single payment.'); }
      mode = e.target.value;
      if (mode === 'split' && pay.length < 2) pay = [blank('Advance payment', 50, issueEl().value), blank('Balance payment', 50, '')];
      if (mode === 'full') pay = [blank('Full payment', 100, dueEl().value)];
      payPaint();
    };
    document.querySelectorAll('[data-preset]').forEach((b) => b.onclick = () => {
      if (pay.some((p) => p.paid)) return alert('Some instalments are already paid, so a preset cannot replace them.');
      const pcs = b.dataset.preset.split(',').map(Number);
      pay = pcs.map((pc, i) => blank(i === 0 ? 'Advance payment' : i === pcs.length - 1 ? (pcs.length === 2 ? 'Balance payment' : 'Final payment') : 'Second instalment', pc, i === 0 ? issueEl().value : ''));
      mode = 'split'; payPaint();
    });
    $('#padd').onclick = () => { pay.push(blank('Instalment', 0, '')); payPaint(); };
    $('#pays').oninput = (e) => {
      const t = e.target, i = t.dataset.p; if (i === undefined) return;
      if (t.dataset.k === 'percent') t.value = t.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').replace(/(\.\d\d).+/, '$1');
      pay[i][t.dataset.k] = t.value;
      if (t.dataset.k === 'due') dueEl().value = lastDue();
      payAmounts();
    };
    $('#pays').onclick = (e) => { const i = e.target.dataset.prm; if (i !== undefined) { pay.splice(+i, 1); payPaint(); } };
    payPaint();
  }
  if (agr) {
    const cust = document.querySelector('[name=customer_id]'), qsel = $('#qsel'), rate = $('#rate');
    const fillQ = (sel) => {
      const mine = quotes.filter((x) => x.customer_id === cust.value);
      qsel.innerHTML = `<option value="">None (enter total manually)</option>${mine.map((x) => `<option value="${x.id}" ${x.id === sel ? 'selected' : ''}>${esc(x.number)} · ${money(x.total)}${x.status === 'accepted' ? '' : ' (' + x.status + ')'}</option>`).join('')}`;
      sync();
    };
    const veh = document.querySelector('[name=vehicle]');
    const sync = () => { const x = quotes.find((y) => y.id === qsel.value); rate.readOnly = !!x; veh.readOnly = !!x; if (x) { rate.value = fmtNum(x.total); veh.value = fleetSummary(x.items); } };
    rate.oninput = () => liveMoney(rate);
    $('#resetTerms').onclick = () => { if (!S.terms) return alert('There are no standard terms yet. Add them under Settings first.'); if (confirm('Replace the terms below with the standard Transportation Services Agreement terms?')) document.querySelector('[name=terms]').value = S.terms; };
    cust.onchange = () => fillQ('');
    qsel.onchange = sync;
    fillQ(f.quotation_id || qid || '');
  }
  $('#ef').onsubmit = async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.target));
    const ferr = $('#ferr'); ferr.textContent = '';
    const bad = (msg, el) => { ferr.textContent = msg; if (el) { el.focus(); el.scrollIntoView({ block: 'center' }); } };
    const item = (n, k) => document.querySelector(`[data-i="${n}"][data-k="${k}"]`);
    if (fd.due_date && fd.due_date < fd.issue_date) return bad(`The ${type === 'invoice' ? 'due' : 'valid-until'} date cannot be before the document date.`, document.querySelector('[name=due_date]'));
    if (agr && fd.start && fd.end && fd.end < fd.start) return bad('The end date cannot be before the start date.', document.querySelector('[name=end]'));
    const fxs = ecur === 'USD' ? fxNow() : null;
    if (!agr && ecur === 'USD' && !fxs) return bad('No US dollar rate is saved for this month. Add it in Settings, under US dollar rates.');
    const toLkr = (x) => (fxs ? r2(x * fxs.rate) : x);
    const row = { type, customer_id: fd.customer_id, issue_date: fd.issue_date, due_date: fd.due_date || null, status: fd.status, notes: fd.notes };
    if (agr) {
      const qt = quotes.find((x) => x.id === fd.quotation_id && x.customer_id === fd.customer_id);
      row.items = qt ? qt.items : []; row.tax_rate = 0; row.total = qt ? qt.total : parseNum(fd.rate); // total always equals the quotation's
      if (!qt && !(row.total > 0)) return bad('Enter the agreed total, or pick an accepted quotation.', $('#rate'));
      if (row.total > MAXAMT) return bad('The agreed total is too large.', $('#rate'));
      row.data = Object.fromEntries(['company', 'service', 'vehicle', 'pickup', 'dropoff', 'start', 'end', 'deposit', 'terms'].map((k) => [k, fd[k] || '']));
      if (qt) row.data.vehicle = fleetSummary(qt.items);
      if (qt) Object.assign(row.data, { kind: kindOf(qt), quotation: qt.number, quotation_id: qt.id, fx: qt.data?.fx });
    } else {
      const live = items.map((it, n) => [it, n]).filter(([i]) => (i.flight || i.activity || i.pickup || '').trim() || +i.rate);
      if (!live.length) return bad('Add at least one line.', $('#add'));
      for (const [i, n] of live) {
        const L = `Line ${n + 1}`, cm = i.section === 'colombo';
        if (!((cm ? i.activity : i.flight) || '').trim()) return bad(`${L}: enter the ${cm ? 'activity' : 'flight number'}.`, item(n, cm ? 'activity' : 'flight'));
        if (!i.date) return bad(`${L}: choose a date.`, item(n, 'date'));
        if (i.section === 'departure' && !!i.pickup_date !== !!i.pickup_time) return bad(`${L}: enter both the hotel pick-up date and time, or leave both empty.`, item(n, i.pickup_date ? 'pickup_time' : 'pickup_date'));
        if (i.section === 'departure' && i.pickup_date && i.pickup_date > i.date) return bad(`${L}: the hotel pick-up cannot be after the flight date.`, item(n, 'pickup_date'));
        const fv = (k) => document.querySelector(`[data-i="${n}"][data-fk="${k}"]`);
        if (i.fleet.some((x) => !x.vehicle)) return bad(`${L}: choose a vehicle.`, fv('vehicle'));
        if (i.fleet.some((x) => !(Number.isInteger(+x.qty) && +x.qty >= 1 && +x.qty <= 50))) return bad(`${L}: the number of vehicles must be a whole number from 1 to 50.`, fv('qty'));
        if (!(Number.isInteger(+i.guests) && +i.guests >= 1 && +i.guests <= 500)) return bad(`${L}: guests must be a whole number from 1 to 500.`, item(n, 'guests'));
        if (!(+i.rate > 0) || +i.rate > MAXAMT) return bad(`${L}: enter a rate greater than 0.`, item(n, 'rate'));
      }
      row.items = live.map(([i]) => { const fleet = i.fleet.map((x) => ({ vehicle: x.vehicle, qty: +x.qty })); return { ...i, ...(i.section === 'departure' ? {} : { pickup_date: '', pickup_time: '' }), fleet, vehicle: fleetText(fleet), guests: +i.guests || 0, rate: toLkr(+i.rate || 0), rate_usd: fxs ? +i.rate || 0 : undefined }; });
      row.tax_rate = 0;
      row.data = { ...(d.data || {}), kind, fx: fxs ? { rate: fxs.rate, month: fxs.month, auto: !!fxs.auto } : undefined };
      row.total = calc(row.items).total;
      if (type === 'invoice') {
        const pel = (i, k) => document.querySelector(`[data-p="${i}"][data-k="${k}"]`);
        let payments;
        if (mode === 'split') {
          if (pay.length < 2) return bad('Add at least two instalments, or switch to Full payment.', $('#padd'));
          let sum = 0;
          for (const [i, p] of pay.entries()) {
            const L = `Instalment ${i + 1}`, pc = +p.percent;
            if (!String(p.label || '').trim()) return bad(`${L}: enter a description.`, pel(i, 'label'));
            if (!(pc > 0 && pc <= 100)) return bad(`${L}: enter a percentage between 0.01 and 100.`, pel(i, 'percent'));
            if (!p.due) return bad(`${L}: choose a due date.`, pel(i, 'due'));
            if (p.due < fd.issue_date) return bad(`${L}: the due date cannot be before the invoice date.`, pel(i, 'due'));
            sum += pc;
          }
          if (Math.abs(sum - 100) > 0.005) return bad(`The percentages add up to ${r2(sum)}%. They must add up to 100%.`, $('#pays'));
          payments = pay.map((p) => ({ label: p.label.trim(), percent: +p.percent, due: p.due, paid: !!p.paid, paidDate: p.paidDate || '' }));
        } else {
          if (!fd.due_date) return bad('Choose the invoice due date.', dueEl());
          const prev = pay.length === 1 ? pay[0] : {};
          payments = [{ label: 'Full payment', percent: 100, due: fd.due_date, paid: !!prev.paid, paidDate: prev.paidDate || '' }];
        }
        row.data = { ...row.data, payments };
        row.due_date = payments.map((p) => p.due).sort().at(-1);
        if (payments.every((p) => p.paid) && row.status !== 'cancelled') row.status = 'paid';
      }
    }
    try {
      const rid = id ? (await q(sb.from('documents').update(row).eq('id', id)), id) : await nextInsert(row);
      if (id && type === 'quotation') await syncLinked({ id, number: d.number, customer_id: row.customer_id, items: row.items, total: row.total, kind, fx: row.data.fx }).catch((e2) => alert(`Saved, but the linked agreement or invoice could not be refreshed: ${e2.message}`));
      // stay on the form: a new document becomes an edit of the saved one (URL swapped without reloading), later saves update it
      if (!id) { id = rid; d.number = (await q(sb.from('documents').select('number').eq('id', rid).single())).number; history.replaceState(null, '', `#/edit/${type}/${rid}`); document.querySelector('h2').textContent = `Edit ${LABEL[type].toLowerCase()} ${d.number}`; $('#fview').href = `#/view/${rid}`; $('#fview').hidden = false; }
      e.target.status.value = row.status; // an invoice with every instalment paid is marked paid on save
      $('#fok').textContent = `Saved at ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`;
    } catch (err) { alert(err.message); }
  };
}

/* ---------- direct PDF download (no print dialog) ---------- */
// html2pdf.js 0.10.2 (html2canvas + jsPDF), loaded only when you click Download PDF; pinned with the hash cdnjs publishes.
const PDF_LIB = { src: 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.2/html2pdf.bundle.min.js', integrity: 'sha512-MpDFIChbcXl2QgipQrt1VcPHMldRILetapBl5MPCA9Y8r7qvlwx1/Mc9hNTzY+kS5kX6PdoDq41ws1HiVNLdZA==' };
let pdfLib = null;
const loadPdfLib = () => pdfLib ||= new Promise((resolve, reject) => {
  if (window.html2pdf) return resolve(window.html2pdf);
  const s = document.createElement('script');
  Object.assign(s, { src: PDF_LIB.src, integrity: PDF_LIB.integrity, crossOrigin: 'anonymous' });
  s.onload = () => resolve(window.html2pdf);
  s.onerror = () => { pdfLib = null; reject(new Error('Could not load the PDF tool. Check your internet connection and try again.')); };
  document.head.appendChild(s);
});

// Excel download (.xlsx) for book-keeping: SheetJS 0.18.5 from cdnjs, loaded only when you click Download Excel; pinned with the hash cdnjs publishes.
const XLSX_LIB = { src: 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js', integrity: 'sha512-r22gChDnGvBylk90+2e/ycr3RVrDi8DIOkIGNhJlKfuyQM4tIRAI062MaV8sfjQKYVGjOBaZBOA87z+IhZE9DA==' };
let xlsxLib = null;
const loadXlsx = () => xlsxLib ||= new Promise((resolve, reject) => {
  if (window.XLSX) return resolve(window.XLSX);
  const s = document.createElement('script');
  Object.assign(s, { src: XLSX_LIB.src, integrity: XLSX_LIB.integrity, crossOrigin: 'anonymous' });
  s.onload = () => resolve(window.XLSX);
  s.onerror = () => { xlsxLib = null; reject(new Error('Could not load the Excel tool. Check your internet connection and try again.')); };
  document.head.appendChild(s);
});
// sheets = { 'Sheet name': [[header…], [row…], …] }; amounts are plain numbers in Rs so they can be summed in Excel
async function downloadXlsx(btn, file, sheets) {
  const label = btn.textContent; btn.disabled = true; btn.textContent = 'Preparing…';
  try {
    const X = await loadXlsx(), wb = X.utils.book_new();
    for (const [name, rows] of Object.entries(sheets)) {
      const ws = X.utils.aoa_to_sheet(rows.length > 1 ? rows : [...rows, ['No data']]);
      ws['!cols'] = rows[0].map((h, c) => ({ wch: Math.min(45, Math.max(String(h).length, ...rows.slice(1).map((r) => String(r[c] ?? '').length)) + 2) }));
      X.utils.book_append_sheet(wb, ws, name.slice(0, 31));
    }
    X.writeFile(wb, `${file} ${today()}.xlsx`);
  } catch (err) { alert(err.message); } finally { btn.disabled = false; btn.textContent = label; }
}
const provNames = (it) => unitsOf(it.assign || {}).map((u) => u.provider).filter(Boolean).join(', ');

// Page breaks for the PDF: the PDF tool slices one tall image at fixed heights and drifts a few pixels per page, so it can cut a
// line in half. Instead, measure every block and push any block that would cross a page boundary down to the next page.
// Headings (and table header rows) move together with the block that follows them.
const A4_PAGE_PX = Math.floor(716 * 2 * 273 / 190) / 2; // = 1028.5: the tool's exact page height in CSS px for a 716px-wide capture at scale 2 (A4, 12mm top/bottom margins)
const paginateForPdf = (root, pageH = A4_PAGE_PX) => {
  const units = [...root.querySelectorAll('tr, p, h3, h4, .sig, .totalbar, table.sumtbl, .logo-doc')].filter((u) => !u.closest('table.sumtbl') || u.matches('table.sumtbl'));
  const isHead = (u, next) => u.matches('h3, h4') || (u.matches('tr') && u.parentElement.tagName === 'THEAD') || (u.matches('p') && !!next && next.matches('.sig')); // headings, table header rows and the line above the signature boxes stick to what follows
  const base = () => root.getBoundingClientRect().top;
  units.forEach((u, i) => {
    let last = u, k = i;
    while (isHead(units[k], units[k + 1]) && units[k + 1]) { k++; last = units[k]; }      // keep a heading with what follows (through a table header row)
    const top = u.getBoundingClientRect().top - base(), bottom = last.getBoundingClientRect().bottom - base();
    const page = Math.floor(top / pageH);
    if (bottom > (page + 1) * pageH - 0.75 && bottom - top <= pageH) {
      const pad = (page + 1) * pageH - top;
      if (u.matches('tr')) {
        const tr = document.createElement('tr'), td = document.createElement('td');
        td.colSpan = 99; td.style.cssText = `height:${pad}px;padding:0;border:0`; tr.appendChild(td); u.parentElement.insertBefore(tr, u);
      } else {
        const sp = document.createElement('div'); sp.style.height = `${pad}px`; u.parentElement.insertBefore(sp, u);
      }
    }
  });
};

/* ---------- drafts of emails and WhatsApp messages for each stage (nothing is ever sent from here) ---------- */
// The stages and which documents they apply to live here; the wording lives in the database (Templates page).
const STAGES = [
  { key: 'quotation_sent', label: 'Quotation sent', types: ['quotation'] },
  { key: 'quotation_followup', label: 'Quotation follow-up', types: ['quotation'] },
  { key: 'quotation_accepted', label: 'Quotation accepted', types: ['quotation'] },
  { key: 'agreement_sent', label: 'Agreement sent for signature', types: ['agreement'] },
  { key: 'agreement_signed', label: 'Agreement signed', types: ['agreement'] },
  { key: 'invoice_sent', label: 'Invoice sent', types: ['invoice'] },
  { key: 'payment_reminder', label: 'Payment reminder', types: ['invoice'] },
  { key: 'payment_received', label: 'Payment received', types: ['invoice'] },
  { key: 'fully_paid', label: 'Fully paid', types: ['invoice'] },
  { key: 'service_reminder', label: 'Service reminder', types: ['quotation', 'invoice', 'agreement'] },
  { key: 'thank_you', label: 'Thank you after the service', types: ['invoice', 'agreement'] },
  { key: 'trip_customer', label: 'Schedule: WhatsApp to the customer (vehicle and driver)', types: ['trip'] },
  { key: 'trip_driver', label: 'Schedule: WhatsApp to the driver (trip details)', types: ['trip'] },
];
const MSG_TOKENS = {
  customer: 'Customer name', organisation: 'Client organisation (agreements) or customer name', business: 'Your business name', subsidiary: 'Subsidiary line from Settings', signatory: 'Authorized signatory', phone: 'Your phone from Settings',
  number: 'Document number', type: 'Document type', date: 'Document date', due: 'Due date', total: 'Total amount', quotation_ref: 'Quotation reference, e.g. “ (quotation QUO-2026-0001)”',
  service_dates: 'First to last service date', next_service: 'Next upcoming service line', next_service_line: '“Next service: …” (empty if none)',
  schedule: 'Payment schedule, one line per instalment', paid: 'Amount paid so far', balance: 'Balance due', next_label: 'Next unpaid instalment: description', next_amount: 'Next unpaid instalment: amount',
  next_date: 'Next unpaid instalment: due date', next_when: '“is due on …” or “was due on …”', next_line: '“Next payment: … due …” (empty if none)',
  driver: 'Schedule: driver name',
  trip_what: 'Schedule: the service, e.g. “Arrival SQ 468”', trip_date: 'Schedule: service date', trip_time: 'Schedule: service time', trip_guests: 'Schedule: number of guests', trip_vehicle: 'Schedule: vehicle type on the quotation',
  trip_details: 'Schedule: full activity text of a traveling line', vehicle_line: 'Schedule: “Vehicle: … number”', driver_line: 'Schedule: “Driver: name (phone)”', track_line: 'Schedule: “Live location: link”', flight_line: 'Schedule: “Flight status: link”', customer_phone: 'Customer phone', trip_note_line: 'Schedule: “Note: …”',
  last_label: 'Latest paid instalment: description', last_amount: 'Latest paid instalment: amount', last_date: 'Latest paid instalment: date', bank: 'Bank details from Settings',
};
let TPL = null;
const loadTemplates = async (force) => { if (!TPL || force) TPL = Object.fromEntries((await q(sb.from('message_templates').select('*'))).map((r) => [r.stage, r])); return TPL; };
const fillMsg = (text, ctx) => String(text || '').replace(/\{\{(\w+)\}\}/g, (_, k) => ctx[k] ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
// WhatsApp wants the international number without + or 0: 0766… becomes 94766…
const waNumber = (p) => { const d = String(p || '').replace(/\D/g, ''); const n = d.startsWith('00') ? d.slice(2) : d.startsWith('0') ? CONFIG.COUNTRY_CODE + d.slice(1) : d; return n.length >= 9 && n.length <= 15 ? n : ''; };

function messageCtx(d, c, f, B, bankLines) {
  const inv = d.type === 'invoice', sch = inv ? schedule(d) : [];
  const paidList = sch.filter((s) => s.paid), unpaid = sch.filter((s) => !s.paid);
  const paid = r2(paidList.reduce((a, s) => a + s.amount, 0)), next = unpaid[0];
  const last = [...paidList].sort((a, b) => String(a.paidDate).localeCompare(String(b.paidDate))).at(-1);
  const items = d.items || [], dates = items.map((i) => i.date).filter(Boolean).sort();
  const up = items.filter((i) => i.date && i.date >= today()).sort((a, b) => `${a.date} ${a.time || ''}`.localeCompare(`${b.date} ${b.time || ''}`))[0];
  const what = (i) => i.section === 'colombo' ? String(i.activity || '').split('\n')[0] : `${i.section === 'departure' ? 'Departure' : 'Arrival'}${i.flight ? ' ' + i.flight : ''}`;
  const next_service = up ? `${fdate(up.date)}${up.time ? ', ' + up.time : ''} – ${what(up)}${up.vehicle ? ` (${up.vehicle})` : ''}` : '';
  return {
    customer: c.name || '', organisation: f.company || c.name || '', business: B.name || '', subsidiary: B.subsidiary || '', signatory: B.signatory || 'Ayushka Weerasinghe', phone: B.phone || '',
    number: d.number, type: d.type === 'agreement' ? 'Transportation Services Agreement' : LABEL[d.type], date: fdate(d.issue_date), due: d.due_date ? fdate(d.due_date) : '', total: dm(d.total),
    quotation_ref: f.quotation ? ` (quotation ${f.quotation})` : '',
    service_dates: !dates.length ? '' : dates[0] === dates.at(-1) ? fdate(dates[0]) : `${fdate(dates[0])} – ${fdate(dates.at(-1))}`,
    next_service, next_service_line: next_service ? `Next service: ${next_service}` : '',
    schedule: sch.map((s, i) => `${i + 1}. ${s.label} – ${r2(+s.percent)}% – ${dm(s.amount)} – due ${s.due ? fdate(s.due) : '—'}${s.paid ? ' (paid)' : ''}`).join('\n'),
    paid: inv ? dm(paid) : '', balance: inv ? dm(r2(Number(d.total) - paid)) : '',
    next_label: next?.label || '', next_amount: next ? dm(next.amount) : '', next_date: next?.due ? fdate(next.due) : '',
    next_when: next ? (next.due ? `${next.due < today() ? 'was due on' : 'is due on'} ${fdate(next.due)}` : 'is due') : '',
    next_line: next ? `Next payment: ${next.label} of ${dm(next.amount)}${next.due ? ` due ${fdate(next.due)}` : ''}.` : '',
    last_label: last?.label || '', last_amount: last ? dm(last.amount) : '', last_date: last?.paidDate ? fdate(last.paidDate) : '',
    bank: bankLines.join('\n'),
    _paid: paid, _hasNext: !!next, _hasPaid: paidList.length > 0, _balance: r2(Number(d.total) - paid),
    _hasUpcoming: !!up, _ended: dates.length > 0 && dates.at(-1) < today(),
  };
}

async function messagePanel(v, d, c, f, B, bankLines) {
  // customers billed in another currency pay cash on arrival: drop the bank/payment-reference lines of the templates ({{bank}} already holds the cash note)
  const cashTpl = (s) => { if (curOf(c) === 'LKR' || !s) return s; const lines = String(s).split('\n'), kept = lines.filter((l) => !/account below|payment reference|bank details/i.test(l)); let out = kept.join('\n').replace(/Sri Lankan Rupees \(LKR\)/g, 'US dollars (US$)'); if (kept.length < lines.length && !out.includes('{{bank}}')) out += '\nPayment will be collected in cash upon arrival.'; return out; };
  const ctx = messageCtx(d, c, f, B, bankLines);
  const stages = STAGES.filter((s) => s.types.includes(d.type));
  const dead = d.status === 'cancelled' || d.status === 'rejected';   // nothing to say to the client about these
  const ok = (k) => dead ? false : k === 'payment_reminder' ? ctx._hasNext : k === 'payment_received' ? ctx._hasPaid && ctx._hasNext : k === 'fully_paid' ? ctx._balance <= 0.004
    : k === 'service_reminder' ? ctx._hasUpcoming : k === 'thank_you' ? ctx._ended : true;
  const suggest = d.type === 'quotation' ? (d.status === 'accepted' ? 'quotation_accepted' : d.status === 'draft' ? 'quotation_sent' : 'quotation_followup')
    : d.type === 'agreement' ? (d.status === 'signed' ? 'agreement_signed' : 'agreement_sent')
    : d.status === 'paid' || ctx._balance <= 0.004 ? 'fully_paid' : d.status === 'draft' ? 'invoice_sent' : ctx._hasPaid ? 'payment_received' : 'payment_reminder';
  const pick = ok(suggest) ? suggest : stages.find((s) => ok(s.key))?.key;
  v.insertAdjacentHTML('beforeend', `<div class="card noprint" id="msgs">
    <div class="row"><h3>Messages to client</h3><a href="#/templates"><button type="button">Edit templates</button></a></div>
    <p class="muted">These are drafts only. Nothing is sent from here: review the text, then send it from your own email or WhatsApp.</p>
    <label>Stage <select id="mstage">${stages.map((s) => `<option value="${s.key}" ${ok(s.key) ? '' : 'disabled'} ${s.key === pick ? 'selected' : ''}>${esc(s.label)}${ok(s.key) ? '' : ' (not applicable yet)'}</option>`).join('')}</select></label>
    <div id="mdraft"></div></div>`);
  const tpls = await loadTemplates();
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); return true; } catch {
      const ta = document.createElement('textarea'); ta.value = text; ta.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(ta); ta.select();
      let done = false; try { done = document.execCommand('copy'); } catch { /* ignore */ } ta.remove(); return done;
    }
  };
  const draw = () => {
    const t = tpls[$('#mstage').value], box = $('#mdraft');
    if ($('#mstage').selectedOptions[0]?.disabled || !pick) { box.innerHTML = `<p class="muted">${dead ? `This document is ${d.status}, so no messages are offered.` : 'Choose a stage that applies to this document right now.'}</p>`; return; }
    if (!t) { box.innerHTML = '<p class="muted">No template for this stage yet. Add it under <a href="#/templates">Edit templates</a>.</p>'; return; }
    box.innerHTML = `<h4>Email</h4><p class="muted">To: ${c.email ? esc(c.email) : 'no email saved for this customer, add the address in your email app'}</p>
      <label>Subject <input id="msubj" maxlength="200"></label>
      <label>Message <textarea id="mmail" rows="12"></textarea></label>
      <p><a class="btnlink primary" id="mmailto">Open in email app</a> <button type="button" data-copy="mmail">Copy message</button> <button type="button" data-copy="msubj">Copy subject</button></p>
      <p class="muted">The email app cannot attach files from this button: use <b>Download PDF</b> above and attach the file yourself.</p><p id="mwarn" class="err"></p>
      <h4>WhatsApp</h4><p class="muted">To: ${waNumber(c.phone) ? esc(c.phone) : 'no valid phone saved for this customer, choose the contact in WhatsApp'}</p>
      <label>Message <textarea id="mwa" rows="7"></textarea></label>
      <p><a class="btnlink primary" id="mwalink" target="_blank" rel="noopener noreferrer">Open WhatsApp</a> <button type="button" data-copy="mwa">Copy message</button></p>
      <p class="muted">WhatsApp cannot attach files from this button either: attach the PDF in WhatsApp.</p><p id="mcopied" class="muted" role="status"></p>`;
    $('#msubj').value = fillMsg(t.subject, ctx); $('#mmail').value = fillMsg(cashTpl(t.email), ctx); $('#mwa').value = fillMsg(cashTpl(t.whatsapp), ctx);
    const sync = () => {
      const mail = `mailto:${encodeURIComponent(c.email || '').replace(/%40/g, '@')}?subject=${encodeURIComponent($('#msubj').value)}&body=${encodeURIComponent($('#mmail').value.replace(/\n/g, '\r\n'))}`;
      $('#mmailto').href = mail;
      $('#mwarn').textContent = mail.length > 1800 ? 'This message is long and some email apps cut it off. Use Copy message instead.' : '';
      $('#mwalink').href = `https://wa.me/${waNumber(c.phone)}?text=${encodeURIComponent($('#mwa').value)}`;
    };
    ['msubj', 'mmail', 'mwa'].forEach((id) => $('#' + id).addEventListener('input', sync)); sync();
  };
  $('#mstage').onchange = draw;
  $('#msgs').onclick = async (e) => {
    const id = e.target.dataset?.copy; if (!id) return;
    $('#mcopied').textContent = (await copyText($('#' + id).value)) ? 'Copied.' : 'Could not copy: select the text and copy it yourself.';
  };
  draw();
}

async function templates(v) {
  const tpls = await loadTemplates(true);
  v.innerHTML = `<h2>Message templates</h2>
    <p class="muted">The wording of the email and WhatsApp drafts for each stage. Placeholders like <code>{{number}}</code> are filled in from the document when you open the draft.</p>
    <form id="tf" class="card" novalidate>
      <label>Stage <select name="stage">${STAGES.map((s) => `<option value="${s.key}">${esc(s.label)}${tpls[s.key] ? '' : ' (empty)'}</option>`).join('')}</select></label>
      <p class="muted" id="tfor"></p>
      <label>Email subject <input name="subject" maxlength="150"></label>
      <label>Email message <textarea name="email" rows="14" maxlength="4000"></textarea></label>
      <label>WhatsApp message <textarea name="whatsapp" rows="8" maxlength="1500"></textarea></label>
      <p id="terr" class="err" role="alert"></p>
      <button class="primary">Save template</button> <span id="tok" class="muted" role="status"></span></form>
    <details class="guide"><summary>Placeholders you can use</summary>
      <table class="gtbl"><thead><tr><th>Type this</th><th>Filled in with</th></tr></thead><tbody>${Object.entries(MSG_TOKENS).map(([k, t]) => `<tr><td><code>{{${k}}}</code></td><td>${esc(t)}</td></tr>`).join('')}</tbody></table>
      <p class="muted">Keep WhatsApp messages short. Email apps cut off very long drafts. Only use facts already on the document.</p></details>`;
  const f = $('#tf');
  const load = () => {
    const t = tpls[f.stage.value] || {}, s = STAGES.find((x) => x.key === f.stage.value);
    f.subject.value = t.subject || ''; f.email.value = t.email || ''; f.whatsapp.value = t.whatsapp || '';
    $('#tfor').textContent = s.types[0] === 'trip' ? 'Used on the Schedule page (WhatsApp only; the email boxes are not used).' : `Used on: ${s.types.join(', ')} pages.`; $('#terr').textContent = ''; $('#tok').textContent = '';
  };
  f.stage.onchange = load; load();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#terr'); err.textContent = '';
    const row = { stage: f.stage.value, subject: f.subject.value.trim(), email: f.email.value.trim(), whatsapp: f.whatsapp.value.trim() };
    const trip = row.stage.startsWith('trip_');   // schedule messages are WhatsApp only
    if (!trip && !row.subject) return (err.textContent = 'Enter the email subject.');
    if (!trip && !row.email) return (err.textContent = 'Enter the email message.');
    if (!row.whatsapp) return (err.textContent = 'Enter the WhatsApp message.');
    for (const text of [row.subject, row.email, row.whatsapp]) {
      const unknown = [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).filter((k) => !(k in MSG_TOKENS));
      if (unknown.length) return (err.textContent = `Unknown placeholder: {{${unknown[0]}}}. See “Placeholders you can use”.`);
      if ((text.match(/\{\{/g) || []).length !== (text.match(/\}\}/g) || []).length || /\{\{(?!\w+\}\})/.test(text)) return (err.textContent = 'A placeholder is not written correctly: it must look like {{number}}.');
    }
    try { await q(sb.from('message_templates').upsert({ ...row, updated_at: new Date().toISOString() })); TPL = null; $('#tok').textContent = 'Saved.'; }
    catch (e2) { err.textContent = e2.message; }
  };
}

/* ---------- view / print ---------- */
async function view(v, id) {
  const d = await q(sb.from('documents').select('*, customers(*)').eq('id', id).single());
  const fx = curOf(d.customers) !== 'USD' ? null : d.data?.fx?.rate > 0 ? { rate: +d.data.fx.rate, month: d.data.fx.month, auto: !!d.data.fx.auto } : fxFor(S.usd_rates, d.issue_date); // the rate used when the document was saved, else the month's current rate
  dm = fx ? (n) => usdFmt(Number(n) / fx.rate) : money;
  const usd = (i) => (i.rate_usd > 0 ? +i.rate_usd : r2(Number(i.rate) / fx.rate)); // US$ as typed, else converted
  const lm = (i) => (fx ? usdFmt(usd(i)) : money(i.rate));
  const usdTotal = fx && d.items?.length ? usdFmt(d.items.reduce((t, i) => t + usd(i), 0)) : null; // sum of the shown lines, so the page adds up
  const c = d.customers || {}, foreign = curOf(c) !== 'LKR'; // customers billed in another currency pay in cash on arrival, so no bank details
  const CASH = 'Payment will be collected in cash upon arrival.';
  const B = S, bankLines = foreign ? [CASH] : (S.bank || '').split('\n').filter((l) => l.trim()), f = d.data || {};
  const bankHtml = foreign ? `<p class="p">${CASH}</p>` : bankLines.length ? bankLines.map((l) => `<p class="p">${esc(l)}</p>`).join('') : '<p class="p err noprint">Bank details are missing: add them in Settings.</p>';
  const termsHtml = (t) => {
    const lines = String(t || '').split('\n').filter((l) => l.trim());
    const legacy = !lines.some((l) => /^(- |\d+\. |\| )/.test(l)); // older agreements: every plain line is a bullet
    let html = '', tbl = [];
    const flush = () => {
      if (!tbl.length) return;
      const [h, ...r] = tbl;
      html += `<table class="tc"><thead><tr>${h.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${r.map((row) => `<tr>${row.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      tbl = [];
    };
    for (const l of lines) {
      if (l.startsWith('| ')) { tbl.push(l.slice(2).split(' | ')); continue; }
      flush();
      html += l.trim() === '{{bank}}' ? bankHtml
        : l.startsWith('# ') ? `<h4>${esc(l.slice(2))}</h4>`
        : l.startsWith('- ') ? `<p class="b">${esc(l.slice(2))}</p>`
        : /^\d+\. /.test(l) ? `<p class="n">${esc(l)}</p>`
        : `<p class="${legacy ? 'b' : 'p'}">${esc(l)}</p>`;
    }
    flush();
    return html;
  };
  const client = f.company || c.name;
  const provider = [B.name, B.subsidiary && B.subsidiary.charAt(0).toLowerCase() + B.subsidiary.slice(1)].filter(Boolean).join(', ');
  const parties = `<h3 class="sec">PARTIES</h3>
    <p class="p">This Transportation Services Agreement (“Agreement”) is entered into on ${esc(ldate(d.issue_date))}, between:</p>
    <p class="p"><b>Service Provider:</b> ${esc(provider)}${B.pv ? ` (PV: ${esc(B.pv)})` : ''}, hereinafter referred to as the “Service Provider”.</p>
    <p class="p"><b>Client:</b> ${esc(client)}, hereinafter referred to as the “Client”.</p>
    <p class="p">The Service Provider and the Client shall collectively be referred to as the “Parties”.</p>`;
  const RL = d.type === 'invoice' ? 'Amount' : 'Rate';
  const section = (key) => {
    const rows = d.items.filter((i) => i.section === key);
    if (!rows.length) return '';
    const cm = key === 'colombo';
    const head = (cm ? '<th>Date</th><th>Time</th><th>Activity</th><th>Guests</th><th>Vehicle</th><th class="r">Rate</th><th>Comments</th>' : '<th>Flight</th><th>Airline</th><th>Date</th><th>Time (CMB)</th>' + (key === 'departure' ? '<th>Leave hotel by</th>' : '') + '<th>Guests</th><th>Vehicle</th><th class="r">Rate</th>').replace('>Rate<', `>${RL}<`);
    const row = (i) => cm
      ? `<td>${esc(fdate(i.date))}</td><td>${esc(i.time)}</td><td class="act">${esc(i.activity || [i.pickup, i.dropoff].filter(Boolean).join(' → '))}</td><td>${esc(i.guests)}</td><td>${esc(i.vehicle)}</td><td class="r">${lm(i)}</td><td class="act">${esc(i.comments)}</td>`
      : `<td>${esc(i.flight)}</td><td>${esc(i.airline)}</td><td>${esc(fdate(i.date))}</td><td>${esc(i.time)}</td>${key === 'departure' ? `<td>${hasPickup(i) ? `${esc(fdate(i.pickup_date))}, ${esc(i.pickup_time)}` : '—'}</td>` : ''}<td>${esc(i.guests)}</td><td>${esc(i.vehicle)}</td><td class="r">${lm(i)}</td>`;
    return `<h3 class="sec">${SECTIONS[key].toUpperCase()}</h3><table class="rates"><thead><tr>${head}</tr></thead><tbody>${rows.map((i) => `<tr>${row(i)}</tr>`).join('')}</tbody></table>`;
  };
  const nClauses = (String(f.terms || '').match(/^# /gm) || []).length, signNo = nClauses ? nClauses + 1 : 21; // follows the last clause in the terms
  const signBlock = `<h4>${signNo}. Signatures</h4><p class="p">By signing below, both Parties acknowledge that they have read, understood and agreed to the terms and conditions of this Agreement.</p>
    <div class="sig"><div><b>FOR THE SERVICE PROVIDER</b><br>${esc(provider)}<br>Name: ${esc(B.signatory || 'Ayushka Weerasinghe')}<br>Date: ${esc(ldate(d.issue_date, '-'))}</div>
    <div><b>FOR THE CLIENT</b><br>${esc(client)}<br>Name: ${esc(c.name)}<br>Designation: ____________________<br>Signature: ____________________<br>Date: ____________________</div></div>`;
  const bank = foreign ? `<h4>Payment</h4><p class="b">${CASH}</p>` : bankLines.length ? `<h4>Bank Details</h4>${bankLines.map((l) => `<p class="b">${esc(l)}</p>`).join('')}` : '';
  const sch = schedule(d), paidSum = r2(sch.filter((s) => s.paid).reduce((a, s) => a + s.amount, 0)), balance = r2(Number(d.total) - paidSum);
  const stamp = d.type !== 'invoice' ? '' : d.status === 'cancelled' ? 'CANCELLED' : balance <= 0.004 ? 'PAID' : paidSum > 0 ? 'PARTLY PAID' : 'UNPAID';
  // invoices show the total only; the line-by-line breakdown stays on the quotation
  const dates = d.items.map((i) => i.date).filter(Boolean).sort();
  const range = dates.length ? (dates[0] === dates.at(-1) ? fdate(dates[0]) : `${fdate(dates[0])} – ${fdate(dates.at(-1))}`) : '';
  const invoiceSummary = `<table class="rates"><thead><tr><th style="text-align:left">Description</th><th class="r">Amount</th></tr></thead><tbody><tr>
    <td class="act" style="font-size:15px">Transportation services${f.quotation ? ` as per quotation ${esc(f.quotation)}` : ''}${range ? `<br><span style="font-size:13px">Service dates: ${esc(range)}</span>` : ''}</td><td class="r">${usdTotal || dm(d.total)}</td></tr></tbody></table>`;
  const invoiceTail = `<h3 class="sec">PAYMENT SCHEDULE</h3>
    <table class="rates pay"><thead><tr><th>#</th><th>Description</th><th>Share</th><th class="r">Amount</th><th>Due date</th><th>Status</th></tr></thead><tbody>${sch.map((s, i) =>
      `<tr><td>${i + 1}</td><td class="act">${esc(s.label)}</td><td>${esc(r2(+s.percent))}%</td><td class="r">${dm(s.amount)}</td><td>${esc(s.due ? fdate(s.due) : '—')}</td>
       <td>${s.paid ? 'Paid' + (s.paidDate ? ' ' + esc(fdate(s.paidDate)) : '') : 'Unpaid'}<span class="noprint"> ${s.paid ? '' : `<input type="date" class="pd" data-pd="${i}" min="${DMIN}" max="${DMAX}" value="${today()}" aria-label="Date paid"> `}<button type="button" class="mini" data-pay="${i}">${s.paid ? 'Mark unpaid' : 'Mark paid'}</button></span></td></tr>`).join('')}</tbody></table>
    <table class="sumtbl"><tr><td>Invoice total</td><td class="r">${usdTotal || dm(d.total)}</td></tr><tr><td>Amount paid</td><td class="r">${dm(paidSum)}</td></tr><tr><td><b>Balance due</b></td><td class="r"><b>${dm(balance)}</b></td></tr></table>
    ${bank || '<p class="p err noprint">Bank details are missing: add them in Settings.</p>'}
    <p class="p">${foreign ? '' : `Please quote invoice number <b>${esc(d.number)}</b> as the payment reference. `}All amounts are in ${fx ? 'US dollars (US$)' : 'Sri Lankan Rupees (LKR)'}.</p>
    <p class="p">Services are subject to the agreed Terms &amp; Conditions.</p>`;
  const agrVeh = (d.items || []).length ? fleetSummary(d.items) : f.vehicle; // follows the quotation's lines
  const body = d.type === 'agreement' ? `
    ${parties}
    ${[f.quotation, f.service, agrVeh, f.pickup, f.dropoff, f.start, f.end, f.deposit].some(Boolean) || (d.total && !d.items.length) ? `<table><tbody>${[['Quotation', f.quotation], ['Service', f.service], ['Vehicles', agrVeh], ['Pick-up', f.pickup], ['Drop-off', f.dropoff], ['Start', f.start ? fdate(String(f.start).slice(0, 10)) : ''], ['End', f.end ? fdate(String(f.end).slice(0, 10)) : ''], ['Agreed total', d.total && !d.items.length ? dm(d.total) : ''], ['Deposit', f.deposit]]
      .filter(([, x]) => x).map(([k, x]) => `<tr><th>${k}</th><td>${esc(x)}</td></tr>`).join('')}</tbody></table>` : ''}
    ${d.items.length ? `${['arrival', 'departure', 'colombo'].map(section).join('')}<div class="totalbar"><span>AGREED TOTAL</span><span>${usdTotal || dm(d.total, 0)}</span></div>` : ''}
    ${termsHtml(f.terms)}${/\{\{bank\}\}/.test(f.terms || '') ? '' : bank}${signBlock}`
  : `${d.type === 'invoice' ? invoiceSummary : ['arrival', 'departure', 'colombo'].map(section).join('')}
      <div class="totalbar"><span>${d.type === 'invoice' ? 'INVOICE TOTAL' : 'TOTAL'}</span><span>${usdTotal || dm(d.total, 0)}</span></div>
      ${d.type === 'invoice' ? invoiceTail : '<p class="b">Rates are per vehicle/run, subject to the attached Terms &amp; Conditions and availability.</p>'}`;

  v.innerHTML = `<div class="row noprint"><span>
      <button class="primary" id="pdf">Download PDF</button>
      <button id="print">Print</button>
      <a href="#/edit/${d.type}/${d.id}"><button>Edit</button></a>
      <a href="#/customer/${d.customer_id}"><button>Customer</button></a>
      ${d.type === 'quotation' ? `<button id="conv">Convert to invoice</button> <a href="#/edit/agreement/-/${d.customer_id}/${d.id}"><button>Create agreement</button></a>` : ''}
      <button class="danger" id="del">Delete</button></span>
      <label style="margin:0">Status <select id="st">${STATUS[d.type].map((s) => `<option ${s === d.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label></div>
    <div class="sheet">
      <div class="row"><div><img src="logo.png" alt="" class="logo-doc"><br><b>${esc(B.name)}</b>${B.subsidiary ? `<br>${esc(B.subsidiary)}${B.pv ? ` (PV ${esc(B.pv)})` : ''}` : ''}<br>${esc(B.address)}<br>${esc([B.phone, B.email].filter(Boolean).join(' · '))}</div>
        <div style="text-align:right"><h2>${d.type === 'agreement' ? 'TRANSPORTATION SERVICES AGREEMENT' : LABEL[d.type].toUpperCase()}</h2>${d.type === 'invoice'
          ? `${esc(d.number)}<br>Invoice date: ${esc(fdate(d.issue_date))}<br>Due date: ${esc(d.due_date ? fdate(d.due_date) : '—')}${f.quotation ? `<br>Ref: ${esc(f.quotation)}` : ''}<br><b class="stamp ${stamp === 'PAID' ? 'ok' : ''}">${stamp}</b>`
          : `${esc(d.number)}${d.type === 'agreement' ? '' : '<br>' + esc(KINDS[kindOf(d)])}<br>Date: ${esc(d.issue_date)}${d.due_date ? `<br>Valid until: ${esc(d.due_date)}` : ''}`}</div></div>
      ${d.type === 'agreement' ? '' : `<p><b>Bill to:</b><br>${esc(c.name)}<br>${esc(c.address)}<br>${esc(c.phone)} ${esc(c.email)}</p>`}
      ${curOf(c) === 'USD' ? (fx ? `<p style="font-size:13px"><b>Currency:</b> US dollars (US$) &nbsp;·&nbsp; <b>Exchange rate:</b> Rs ${esc(fmtNum(String(fx.rate)))} = US$1 &nbsp;·&nbsp; ${fx.auto ? 'market rate' : 'CBSL selling rate'} on 15 ${esc(new Date(fx.month + '-15T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }))}</p>` : '<p class="err noprint">This customer is billed in USD but no USD rate is saved for this month: amounts are shown in Rs. Add the rate in Settings.</p>') : '<p style="font-size:13px"><b>Currency:</b> Sri Lankan rupees (Rs)</p>'}
      ${body}${d.notes ? `<p><b>Notes:</b> ${esc(d.notes)}</p>` : ''}</div>`;
  $('#print').onclick = () => print();
  // file name like "Invoice - Curtin UNI.pdf" (agreements use the client organisation when it is filled in)
  const pdfName = () => `${(d.type === 'agreement' ? 'Agreement' : LABEL[d.type])} - ${d.type === 'agreement' ? (f.company || c.name) : c.name}`.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) + '.pdf';
  $('#pdf').onclick = async (e) => {
    const b = e.currentTarget, label = b.textContent;
    b.disabled = true; b.textContent = 'Preparing PDF…';
    let box, cover;
    const scroll = [window.scrollX, window.scrollY];
    try {
      const html2pdf = await loadPdfLib();
      // render a fixed-width copy (716px = A4 minus 10mm margins at 96dpi, the tool does not shrink content) so the PDF looks the same on a phone as on a desktop, without the on-screen-only buttons.
      // It sits at the top-left (the renderer clips anything far off-screen) under a cover that hides it from view.
      window.scrollTo(0, 0);
      cover = document.createElement('div');
      cover.style.cssText = 'position:fixed;inset:0;z-index:10001;background:var(--bg,#fff);display:grid;place-items:center;font:600 16px system-ui';
      cover.textContent = 'Preparing PDF…'; document.body.appendChild(cover);
      box = document.createElement('div');
      box.style.cssText = 'position:absolute;left:0;top:0;z-index:10000;width:716px;background:#fff';
      const copy = document.querySelector('.sheet').cloneNode(true);
      copy.style.cssText = 'width:716px;overflow:visible;border:0;padding:0';
      copy.querySelectorAll('.noprint').forEach((x) => x.remove());
      box.appendChild(copy); document.body.appendChild(box);
      const worker = html2pdf().set({
        margin: [12, 10, 12, 10], filename: pdfName(),
        image: { type: 'jpeg', quality: 0.92 }, html2canvas: { scale: 2, useCORS: true, backgroundColor: '#fff' },
        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true },
        pagebreak: { mode: ['css'] }, // breaks are placed by paginateForPdf
      }).from(copy);
      // the tool renders its own copy; its width (and so its page height) can differ by a few px, so measure that one
      const container = await worker.toContainer().get('container');
      paginateForPdf(container, Math.floor(Math.round(container.getBoundingClientRect().width * 2) * 273 / 190) / 2);
      await worker.toCanvas().toPdf().save();
    } catch (err) { alert(err.message || 'Could not create the PDF.'); }
    finally { box?.remove(); cover?.remove(); window.scrollTo(...scroll); b.disabled = false; b.textContent = label; }
  };
  if (d.type === 'invoice') v.querySelectorAll('[data-pay]').forEach((b) => b.onclick = async () => {
    try {
      const i = +b.dataset.pay, was = sch[i].paid;
      const pays = (d.data?.payments?.length ? d.data.payments : [{ label: 'Full payment', percent: 100, due: d.due_date || '', paid: false, paidDate: '' }]).map((x) => ({ ...x }));
      if (d.status === 'paid' && was) pays.forEach((p, k) => { if (k !== i && !p.paid) { p.paid = true; p.paidDate = p.paidDate || d.issue_date; } }); // old 'paid' invoice: keep the others paid
      pays[i].paid = !was;
      pays[i].paidDate = was ? '' : (v.querySelector(`[data-pd="${i}"]`)?.value || today());
      const all = pays.every((p) => p.paid);
      const status = d.status === 'cancelled' ? d.status : all ? 'paid' : d.status === 'paid' ? 'sent' : d.status;
      await q(sb.from('documents').update({ data: { ...(d.data || {}), payments: pays }, status }).eq('id', id));
      route(true);
    } catch (err) { alert(err.message); }
  });
  $('#st').onchange = async (e) => { try { await q(sb.from('documents').update({ status: e.target.value }).eq('id', id)); } catch (err) { alert(err.message); } };
  $('#del').onclick = async () => {
    if (!confirm(`Permanently delete ${d.number}?`)) return;
    try { await q(sb.from('documents').delete().eq('id', id)); location.hash = `#/list/${d.type}`; } catch (err) { alert(err.message); }
  };
  messagePanel(v, d, c, f, B, bankLines).catch((err) => { v.insertAdjacentHTML('beforeend', `<p class="err noprint">Could not load the message drafts: ${esc(err.message)}</p>`); });
  if (d.type === 'quotation') $('#conv').onclick = async () => {
    try {
      const { id: _i, number: _n, created_at: _c, customers: _cu, ...rest } = d;
      const nid = await nextInsert({ ...rest, type: 'invoice', status: 'draft', issue_date: today(), due_date: today(), data: { ...(rest.data || {}), quotation: d.number, quotation_id: d.id } });
      location.hash = `#/view/${nid}`;
    } catch (err) { alert(err.message); }
  };
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {}); // installable app (PWA)
boot();

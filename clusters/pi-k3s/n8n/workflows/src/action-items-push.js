// Build ntfy JSON publishes for the parents' action-item pushes (workflow
// "Action Items (ntfy)"). Input: open action-item rows from Postgres, all with the same
// `mode`: 'new' (an item just arrived) or 'morning' (the 7am chase). Empty input -> no push.
// One output item = one notification, published as JSON to the ntfy root URL.
//
// Each parent has their own topic so the Done button can ack as that person; an item is
// closed for everyone as soon as either parent acks it.
const PEOPLE = ['matt', 'julia'];
const BOARD = 'https://board.lab.mtgibbs.dev/';
const ACK = 'https://board.lab.mtgibbs.dev/api/ack';   // LAN/tailnet only; nginx injects the token
// Public Done link (Cloudflare tunnel -> workflow "Action Item Done"). The button carries a
// random per-item, per-parent token minted by the rows query; the token can only mark that
// one item done for that one parent. Works on any network, no Tailscale needed.
const DONE = 'https://n8n-hook.mtgibbs.dev/webhook/action-done';
const MAX_LINES = 12;

const rows = $input.all().map(i => i.json).filter(r => r && r.id != null);
if (!rows.length) return [];

const KID = { ronin: 'Ronin', rory: 'Rory', both: 'Both kids' };
const kid = r => KID[r.student] || '';
// Titles are model output over outside text: one line, no control characters, capped.
const clean = s => String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
const days = r => (r.due_day && r.today)
  ? Math.round((Date.parse(r.due_day + 'T00:00:00Z') - Date.parse(r.today + 'T00:00:00Z')) / 86400000)
  : null;
// due_local is 'YYYY-MM-DDTHH:MM' built from the stored date components (floating local).
const when = r => {
  const m = String(r.due_local || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return 'no date';
  const [, Y, Mo, D, H, Mi] = m;
  const wd = new Date(Date.UTC(+Y, +Mo - 1, +D)).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const date = `${wd} ${+Mo}/${+D}`;
  if (H === '00' && Mi === '00') return date;
  const h = +H, ap = h >= 12 ? 'PM' : 'AM', h12 = ((h + 11) % 12) + 1;
  return `${date}, ${h12}:${Mi} ${ap}`;
};
const urgency = r => {
  const d = days(r);
  if (d === null) return '';
  if (d < 0) return 'OVERDUE';
  if (d === 0) return 'TODAY';
  if (d === 1) return 'Tomorrow';
  return '';
};
const line = r => {
  const u = urgency(r), k = kid(r);
  return `${u ? u + ': ' : ''}${k ? '[' + k + '] ' : ''}${clean(r.title)} — ${when(r)}${r.amount ? ' (' + clean(r.amount) + ')' : ''}`;
};
const view = { action: 'view', label: 'Board', url: BOARD };
const tokenOf = (r, person) => {
  let t = r.done_tokens; if (typeof t === 'string') { try { t = JSON.parse(t); } catch (e) { t = null; } }
  const v = t && t[person];
  return /^[a-f0-9]{64}$/.test(String(v || '')) ? v : null;
};
const done = (r, person) => {
  const token = tokenOf(r, person);
  const base = { action: 'http', label: 'Done', method: 'POST', headers: { 'Content-Type': 'application/json' }, clear: true };
  // seen:true / a token = set, never toggle: a second tap must not re-open the item.
  return token
    ? { ...base, url: DONE, body: JSON.stringify({ token }) }
    : { ...base, url: ACK, body: JSON.stringify({ item_id: Number(r.id), person, seen: true }) };   // no token: LAN fallback
};
const single = (r, person, lead, priority) => ({
  topic: `actions-${person}`,
  title: `${lead}${kid(r) ? ' (' + kid(r) + ')' : ''}`,
  message: line(r),
  tags: ['school'],
  priority,
  actions: [done(r, person), view],
});

const out = [];
const todo = rows.filter(r => r.type !== 'missing');
const mode = rows[0].mode;

if (mode === 'new') {
  for (const r of todo) for (const p of PEOPLE) out.push(single(r, p, 'New school to-do', 3));
  return out.map(json => ({ json }));
}

// morning: one digest of everything open, then a Done-button push per item due now.
const missing = {};
for (const r of rows) if (r.type === 'missing') missing[kid(r) || 'Student'] = (missing[kid(r) || 'Student'] || 0) + 1;
const lines = todo.slice(0, MAX_LINES).map(r => '• ' + line(r));
if (todo.length > MAX_LINES) lines.push(`…and ${todo.length - MAX_LINES} more on the board`);
for (const [k, n] of Object.entries(missing)) lines.push(`• [${k}] ${n} missing assignment${n === 1 ? '' : 's'} in Canvas`);
const title = todo.length ? `School: ${todo.length} to do` : 'School: missing work';
for (const p of PEOPLE) {
  out.push({ topic: `actions-${p}`, title, message: lines.join('\n'), tags: ['school'], priority: 3, actions: [view] });
}
for (const r of todo.filter(r => r.done_button === true)) {
  for (const p of PEOPLE) out.push(single(r, p, urgency(r) === 'OVERDUE' ? 'Overdue' : 'Due now', 4));
}
return out.map(json => ({ json }));

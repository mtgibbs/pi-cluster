const resp = $input.first().json;
let content = (((resp.choices || [])[0] || {}).message || {}).content || '';
content = content.replace(/```json/gi, '').replace(/```/g, '').trim();
const s = content.indexOf('['), e = content.lastIndexOf(']');
let arr = [];
if (s >= 0 && e > s) {
  try { arr = JSON.parse(content.slice(s, e + 1)); }
  catch (err) { arr = [{ type: 'info', title: 'PARSE_ERROR', source_hint: content.slice(0, 300), confidence: 0 }]; }
}
if (!Array.isArray(arr)) arr = [];
const src = ($('Inbound Mail Webhook').first().json.body) || {};
// stable per-EMAIL identity (msgId) — feeds the deterministic item_key computed
// below, the SINGLE SOURCE OF TRUTH the Store node upserts on. So re-processing/
// retries update rows in place (stable ids) rather than duplicating or re-minting.
const source_msg_id = String(src.messageId || `${src.from || ''}|${src.subject || ''}|${src.date || ''}`);
// normalized title slug: lowercase, non-alphanumerics → '-', collapsed, first ~40 chars.
const slugify = (t) => String(t || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 40);
// LLM occasionally returns the literal string "null" / "None" for nullable fields;
// coalesce ALL nullable string fields through this helper so we store real null.
const nz = (v) => (v && v !== 'null' && v !== 'None') ? v : null;
// Known senders (family_profile.senders): if a school's address maps to exactly one kid, an
// item the model left as "unknown" belongs to that kid. '@domain' entries match by suffix.
let senderKid = null;
try {
  const fam = $('Family Context').first().json || {};
  const prof = Array.isArray(fam.profile) ? fam.profile : JSON.parse(fam.profile || '[]');
  const from = String(src.from || '').toLowerCase();
  const hits = prof.filter(p => (p.senders || []).some(a => {
    a = String(a || '').toLowerCase().trim();
    return a && (a.startsWith('@') ? from.endsWith(a) : from === a);
  })).map(p => p.student);
  if (hits.length === 1) senderKid = hits[0];
} catch (err) {}
const KIDS = ['ronin', 'rory', 'both', 'unknown'];
const emailDay = (() => { const d = Date.parse(src.date || ''); return isNaN(d) ? null : d; })();
return arr.map(r => {
  // relevance:"low" = aimed at a grade/class/team neither kid is in. Keep it as an FYI, but
  // off the calendars, reminders and action-item pushes.
  const low = r.relevance === 'low';
  // The prompt's enum says "dues"; every reader (board, ICS, reminders, digest) says "due".
  // Normalize at the write so the two can't drift again.
  const type = low ? 'info' : (r.type === 'dues' ? 'due' : (r.type || 'info'));
  const title = r.title || '';
  let due_at = nz(r.dueAt);
  // Small models sometimes put words in dueAt ("White", "2026"). Anything that is not a
  // real YYYY-MM-DD[...] date is dropped rather than failing the whole email at Store.
  if (due_at && !(/^\d{4}-\d{2}-\d{2}/.test(String(due_at)) && !isNaN(Date.parse(String(due_at))))) due_at = null;
  // Year rollover: a December email saying "January 8" means next January, and small
  // models often keep the email's year. A due date more than 300 days BEFORE the email is
  // taken as that slip and moved forward one year.
  if (due_at && emailDay) {
    const m = String(due_at).match(/^(\d{4})(-\d{2}-\d{2}.*)$/);
    const day = m && Date.parse(String(due_at).slice(0, 10) + 'T00:00:00Z');
    if (m && !isNaN(day) && emailDay - day > 300 * 86400000) due_at = (Number(m[1]) + 1) + m[2];
  }
  let student = KIDS.includes(r.student) ? r.student : 'unknown';
  if (student === 'unknown' && senderKid) student = senderKid;
  const amount = nz(r.amount);
  const course = nz(r.class);
  // due_date = YYYY-MM-DD of due_at, '' when null (matches docs/feed all-day contract:
  // take the date portion verbatim, no TZ conversion).
  const due_date = due_at ? String(due_at).slice(0, 10) : '';
  // plain TEXT composite — no md5, no crypto. slug included for ALL items so two
  // distinct same-day items (same type|student|due_date) don't collapse.
  const item_key = [source_msg_id, type, student, due_date, amount || '', course || '', slugify(title)].join('|');
  return { json: {
    source_msg_id,
    type,
    title,
    due_at,
    student,
    action_required: !low && r.actionRequired === true,
    amount,
    teacher: nz(r.teacher),
    course,
    source_hint: nz(r.source_hint),
    confidence: (typeof r.confidence === 'number' ? r.confidence : null),
    source_channel: src.envelopeTo || '',
    source_subject: src.subject || '',
    source_from: src.from || '',
    original_from: nz(r.originalFrom),
    body_text: src.text ? String(src.text).replace(/\u0000/g, '').slice(0, 10000) : null,
    item_key
  } };
});

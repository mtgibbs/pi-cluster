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
// item the model left as "unknown" or "both" belongs to that kid. '@domain' entries match by suffix.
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
// Which kid, decided in code where the facts allow it (small models guess):
//  - classKid(text): the text names a class only one kid takes (from the live Canvas list).
//  - schoolKid: the subject or sender names one kid's school, in full or by initials (CHS).
const norm = (v) => ' ' + String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
const GENERIC = new Set(['tag', 'honors', 'advanced', 'accelerated', 'period', 'periods', 'course', 'class', 'the', 'and', 'for', 'grade']);
const phrasesOf = (course) => {
  // drop teacher names (ALL-CAPS words), numbers and filler; keep the subject words
  const w = String(course || '').split(/[^A-Za-z0-9']+/).filter(x => x && !/^[A-Z]{4,}$/.test(x) && !/\d/.test(x) && !/'s$/i.test(x))
    .map(x => x.toLowerCase()).filter(x => x.length >= 3 && !GENERIC.has(x));
  const out = new Set();
  if (w.length === 1 && w[0].length >= 4) out.add(w[0]);
  for (let i = 0; i + 1 < w.length; i++) out.add(w[i] + ' ' + w[i + 1]);
  return [...out];
};
let kidPhrases = {}, schoolKid = null;
try {
  const fam = $('Family Context').first().json || {};
  const arr = (v) => Array.isArray(v) ? v : JSON.parse(v || '[]');
  for (const row of arr(fam.courses)) kidPhrases[row.student] = [...new Set(arr(row.courses).flatMap(phrasesOf))];
  const all = Object.values(kidPhrases).flat();
  for (const k of Object.keys(kidPhrases)) kidPhrases[k] = kidPhrases[k].filter(p => all.filter(x => x === p).length === 1);
  const head = `${src.subject || ''} ${src.fromName || ''}`;
  const hits = arr(fam.profile).filter(p => {
    const name = String(p.school || '').trim(); if (!name) return false;
    const initials = name.split(/\s+/).map(x => x[0]).join('').toUpperCase();
    return norm(head).includes(norm(name)) || (initials.length >= 3 && new RegExp('\\b' + initials + '\\b').test(head));
  }).map(p => p.student);
  if (hits.length === 1) schoolKid = hits[0];
} catch (err) {}
const classKid = (text) => {
  const h = norm(text);
  const hits = Object.keys(kidPhrases).filter(k => kidPhrases[k].some(p => h.includes(' ' + p + ' ')));
  return hits.length === 1 ? hits[0] : null;
};
// The model over-uses "submit" (it called a test "submit"), so a to-do must show some
// evidence of one (a form, a fee, something due) in its own words: title, quoted hint, amount.
const ACTIONS = {
  sign: /sign|permission|form|slip|waiver/i,
  pay: /\$|\bpay|fee\b|cost|order|dues?\b|ticket|purchase|buy/i,
  bring: /bring|wear|pack\b|donat/i,
  rsvp: /rsvp|regist|sign.?up|apply|application|nominat|volunteer/i,
  submit: /\bdue\b|submit|turn(ed)? in|return|order|form|deadline|upload/i,
};
const KIDS = ['ronin', 'rory', 'both', 'unknown'];
const emailDay = (() => { const d = Date.parse(src.date || ''); return isNaN(d) ? null : d; })();
// Nothing extracted: still emit one marker row so the chain reaches Cleanup and this
// email's rows from an earlier read are removed. Store skips it (no item_key).
if (!arr.length) return [{ json: { source_msg_id, item_key: null } }];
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
  // models often keep the email's year. A due date far BEFORE the email is
  // taken as that slip and moved forward one year.
  // (More than 180 days back AND landing within ~6 months ahead once moved: an October
  // email's "January 8" rolls; a November email's "August 29" missing-work date does not.)
  if (due_at && emailDay) {
    const m = String(due_at).match(/^(\d{4})(-\d{2}-\d{2}.*)$/);
    const day = m && Date.parse(String(due_at).slice(0, 10) + 'T00:00:00Z');
    const DAY = 86400000, ahead = day + 365 * DAY - emailDay;
    if (m && !isNaN(day) && emailDay - day > 180 * DAY && ahead <= 185 * DAY) due_at = (Number(m[1]) + 1) + m[2];
  }
  let student = KIDS.includes(r.student) ? r.student : 'unknown';
  const byClass = classKid(`${r.class || ''} ${title}`) || classKid(src.subject);
  // Order of trust: a class only one kid takes, then the school the mail is from, then the model.
  if (byClass) student = byClass;
  else if (schoolKid || senderKid) student = schoolKid || senderKid;
  // A to-do is something to sign, pay, bring, rsvp or submit. Older replies without the
  // "action" field fall back to the model's boolean. Nothing already past is a to-do.
  const act = String(r.action || '').toLowerCase();
  const dueDay = due_at ? Date.parse(String(due_at).slice(0, 10) + 'T00:00:00Z') : NaN;
  const past = emailDay && !isNaN(dueDay) && dueDay < emailDay - 2 * 86400000;
  const evid = `${title} ${r.source_hint || ''} ${nz(r.amount) || ''}`;
  const todo = !low && !past && (r.action === undefined ? r.actionRequired === true : !!(ACTIONS[act] && Object.values(ACTIONS).some(re => re.test(evid))));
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
    action_required: todo,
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

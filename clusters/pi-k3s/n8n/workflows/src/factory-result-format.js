// The factory intake's callback (mtgibbs/fabro-factory factory/intake/service.py notify) -> one ntfy push. Two events:
//   submitted — a request became a Fabro run;  finished — the run ended (verdict, PR link, reasons).
// The body is DATA from the intake (and, inside it, model-written titles/objections): clipped, never executed.
const body = ($input.first().json || {}).body;
if (!body || typeof body !== 'object') throw new Error('factory-result: no JSON body');
const str = (v, n) => (typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v))).slice(0, n);
const header = (s, n) => String(s || '').replace(/[^\x20-\x7E]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const url = v => (/^https:\/\/[A-Za-z0-9.-]+\/[\x21-\x7E]*$/.test(String(v || '')) ? String(v) : '');

const event = str(body.event, 32), title = str(body.title, 200), origin = str(body.origin, 80);
const run = str(body.run_id, 64), target = str(body.target, 64);
const lines = [];
let push;
if (event === 'submitted') {
  lines.push(`Factory run started for: ${title}`, `target ${target} · from ${origin}`, `run ${run}`);
  push = { title: header(`factory: started - ${title}`, 120), tags: 'factory', priority: '2', click: url(body.run_url) };
} else if (event === 'finished') {
  const verdict = str(body.verdict, 40) || 'no verdict', pr = url(body.pr);
  lines.push(`${title}`, `verdict: ${verdict}${body.class ? ` · class ${str(body.class, 4)}` : ''} · run ${str(body.run_status, 16)}`);
  const reasons = (Array.isArray(body.reasons) ? body.reasons : []).slice(0, 5).map(r => `- ${str(r, 200)}`);
  if (reasons.length) lines.push('', ...reasons);
  if (body.objections) lines.push('', str(body.objections, 1500));
  lines.push('', pr ? `PR (your review): ${pr}` : 'No PR was opened.', `from ${origin} · run ${run}`);
  const needsMatt = !!pr;
  push = { title: header(`factory: ${verdict} - ${title}`, 120), tags: needsMatt ? 'factory,eyes' : 'factory',
           priority: needsMatt ? '4' : '3', click: pr };
} else {
  throw new Error(`factory-result: unknown event ${JSON.stringify(event)}`);
}
return [{ json: { ...push, message: lines.join('\n').slice(0, 3800) } }];

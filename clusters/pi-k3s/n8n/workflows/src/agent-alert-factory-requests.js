// From the ledger row just written (Insert Ledger ... RETURNING; no row = duplicate callback = nothing runs):
// take the ops-investigator's `plan` outputs (rule mcp-tool-defect only) and turn each into ONE factory-intake
// request (mtgibbs/fabro-factory docs/design/factory-intake.md §1). Plain code, no model. n8n decides WHEN; the intake decides HOW
// (target allowlist, render, admission) and re-validates everything, so this node only shapes and routes.
//
// Output: one item per request, {url, body}; zero items when there is nothing to send.
const INTAKE_URL = 'http://factory-intake.fabro.svc.cluster.local:8080/requests';
const AGENT = 'ops-investigator';
// Which target takes which resource. MUST equal the factory contract's targets.json `accepts` (vendor/factory-contract/)
// (test/factory-intake.test.js checks). A plan no target accepts is not sent anywhere.
const TARGETS = [
  { name: 'pi-cluster-mcp', accepts: [/^mcp-homelab\/McpTool\/[A-Za-z0-9_]+$/] },
];
const RULES = new Set(['mcp-tool-defect']);   // the runtime's MCP_PLAN_RULES (test checks)
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
// The intake's byte caps (the contract's request.schema.json, vendor/factory-contract/); clip below them so a long section is
// shortened here rather than refused there.
const CAPS = { found: 4000, evidence: 8000, proposed_change: 4000, verify: 4000 };

function sha256hex(str) {
  const b = [];
  for (const ch of str) {
    let c = ch.codePointAt(0);
    if (c < 0x80) b.push(c);
    else if (c < 0x800) b.push(0xc0 | c >> 6, 0x80 | c & 63);
    else if (c < 0x10000) b.push(0xe0 | c >> 12, 0x80 | c >> 6 & 63, 0x80 | c & 63);
    else b.push(0xf0 | c >> 18, 0x80 | c >> 12 & 63, 0x80 | c >> 6 & 63, 0x80 | c & 63);
  }
  const K = [];
  for (let n = 2, found = 0; found < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (prime) { K.push((Math.pow(n, 1 / 3) % 1) * 4294967296 >>> 0); found++; }
  }
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = b.length * 8;
  b.push(0x80);
  while (b.length % 64 !== 56) b.push(0);
  for (let i = 7; i >= 0; i--) b.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 255);
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < b.length; o += 64) {
    const w = new Array(64);
    for (let i = 0; i < 16; i++) w[i] = (b[o + 4 * i] << 24 | b[o + 4 * i + 1] << 16 | b[o + 4 * i + 2] << 8 | b[o + 4 * i + 3]) >>> 0;
    for (let i = 16; i < 64; i++) {
      const s0 = r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, bb, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
    }
    const v = [a, bb, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) H[i] = (H[i] + v[i]) >>> 0;
  }
  return H.map(x => x.toString(16).padStart(8, '0')).join('');
}

// Clip to a UTF-8 byte budget without splitting a character.
const clip = (s, bytes) => {
  let t = String(s || '').replace(/\r\n?/g, '\n').trim(), n = 0, out = '';
  for (const ch of t) {
    const len = ch.codePointAt(0) < 0x80 ? 1 : ch.codePointAt(0) < 0x800 ? 2 : ch.codePointAt(0) < 0x10000 ? 3 : 4;
    if (n + len > bytes) return out + (bytes - n >= 14 ? ' [truncated]' : '');
    out += ch; n += len;
  }
  return out;
};
const oneLine = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

const row = $input.first().json || {};
if (!row.run_id || row.agent !== AGENT) return [];
let outputs = row.outputs;
if (typeof outputs === 'string') { try { outputs = JSON.parse(outputs); } catch (e) { outputs = []; } }

const items = [], seen = new Set();
for (const o of Array.isArray(outputs) ? outputs : []) {
  if (!o || o.kind !== 'plan') continue;
  const fp = o.fingerprint || {}, p = o.plan || {};
  if (!RULES.has(fp.rule) || typeof fp.resource !== 'string') continue;
  const target = TARGETS.find(t => t.accepts.some(re => re.test(fp.resource)));
  if (!target) continue;
  const title = oneLine(o.title, 200);
  if (!title || typeof p.found !== 'string' || !p.found.trim() || typeof p.proposed_change !== 'string' || !p.proposed_change.trim()) continue;
  const dedupe_key = sha256hex(`${AGENT}|${fp.rule}|${fp.resource}`);
  if (seen.has(dedupe_key)) continue;
  seen.add(dedupe_key);
  const source = { kind: 'agent', agent: AGENT };
  if (/^[A-Za-z0-9_-]{1,64}$/.test(String(row.run_id))) source.run_id = String(row.run_id);
  items.push({ json: { url: INTAKE_URL, body: {
    v: 1, target: target.name, source, dedupe_key, title,
    severity: SEVERITIES.includes(o.severity) ? o.severity : 'low',
    problem: Object.fromEntries(Object.entries(CAPS).map(([k, cap]) => [k, clip(p[k], cap)])),
  } } });
}
return items;

// Offline tests for the n8n side of the factory intake (mtgibbs/fabro-factory docs/design/factory-intake.md): the ops-investigator
// alert workflow's Factory Requests node, the factory-request webhook and the factory-result workflow.
// Checked against the vendored factory contract (vendor/factory-contract/), never factory code. Node only.
// Run: node clusters/pi-k3s/n8n/workflows/test/factory-intake.test.js
const fs = require('fs'), path = require('path'), assert = require('assert'), crypto = require('crypto');
const WF = path.resolve(__dirname, '..');
const ROOT = path.resolve(WF, '../../../..');
const SRC = path.join(WF, 'src');
// The factory's published contract (docs/adr/010-factory-extraction.md): never read factory code.
const CONTRACT = path.join(WF, 'vendor/factory-contract');
const contract = f => JSON.parse(fs.readFileSync(path.join(CONTRACT, f), 'utf8'));

function run(file, input, nodes = {}) {
  const items = (Array.isArray(input) ? input : [input]).map(j => ({ json: j }));
  const $input = { first: () => items[0], all: () => items };
  const $ = name => {
    if (!(name in nodes)) throw new Error(`Referenced node is unexecuted: ${name}`);
    const its = [].concat(nodes[name]).map(j => ({ json: j }));
    return { first: () => its[0], all: () => its };
  };
  return new Function('$input', '$', '$execution', fs.readFileSync(path.join(SRC, file), 'utf8'))($input, $, {});
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let n = 0;
const ok = name => { n++; console.log('ok', name); };

const plan = (o = {}) => ({ kind: 'plan', title: 'get_tailscale_status reports the tailnet down while it is up',
  severity: 'low', fingerprint: { rule: 'mcp-tool-defect', resource: 'mcp-homelab/McpTool/get_tailscale_status' },
  plan: { found: 'get_tailscale_status returned connected=false', evidence: 'homelab__get_tailscale_status: connected=false; homelab__curl_ingress 200',
    likely_cause: 'inference: reads a stale field', proposed_change: 'Report connected from the live peer state.',
    risk: 'none', verify: 'call get_tailscale_status while the tailnet is up: connected=true', rollback: 'revert' }, ...o });
const ledger = (outputs, o = {}) => ({ run_id: 'ops-investigator-7f3a', agent: 'ops-investigator', outcome: 'needs_human',
  exit_reason: 'completed', summary: 's', outputs, ...o });

// ---------------------------------------------------------------- lock-step with the code it mirrors
{
  const js = fs.readFileSync(path.join(SRC, 'agent-alert-factory-requests.js'), 'utf8');
  const jsTargets = [...js.match(/const TARGETS = \[([\s\S]*?)\n\];/)[1].matchAll(/name: '([a-z0-9-]+)', accepts: \[(.*?)\] \}/g)]
    .map(m => ({ name: m[1], accepts: [...m[2].matchAll(/\/(.*?)\/(?=[,\]]|$)/g)].map(x => x[1].replace(/\\\//g, '/')) }));
  const routed = contract('targets.json').filter(t => t.accepts.length).map(t => ({ name: t.name, accepts: t.accepts }));
  assert.deepStrictEqual(jsTargets, routed, 'TARGETS must equal the contract targets.json (name + accepts)');
  const py = fs.readFileSync(path.join(ROOT, 'scripts/agentruntime/result.py'), 'utf8');
  const runtimeRules = [...py.match(/MCP_PLAN_RULES = \{([\s\S]*?)\n\}/)[1].matchAll(/^    "([a-z0-9-]+)":/gm)].map(m => m[1]);
  const jsRules = [...js.match(/const RULES = new Set\(\[(.*?)\]\)/)[1].matchAll(/'([a-z0-9-]+)'/g)].map(m => m[1]);
  assert.deepStrictEqual(jsRules, runtimeRules, 'RULES must equal the runtime MCP_PLAN_RULES');
  const manifest = fs.readFileSync(path.join(ROOT, 'clusters/pi-k3s/agents/manifests/ops-investigator.yaml'), 'utf8');
  for (const r of runtimeRules) assert.ok(manifest.includes(r), `ops-investigator prompt names ${r}`);
  ok('targets, rules and prompt agree with the factory contract and the runtime');
}
{
  const alert = JSON.parse(fs.readFileSync(path.join(WF, 'agent-alert.json'), 'utf8'));
  const node = name => alert.nodes.find(x => x.name === name);
  assert.strictEqual(node('Factory Requests').parameters.jsCode, fs.readFileSync(path.join(SRC, 'agent-alert-factory-requests.js'), 'utf8'));
  assert.strictEqual(node('Parse Result').parameters.jsCode, fs.readFileSync(path.join(SRC, 'agent-sec-parse-result.js'), 'utf8'),
    'alert Parse Result keeps plan structure (the sec-researcher parser)');
  assert.ok(alert.connections['Insert Ledger'].main[0].some(c => c.node === 'Factory Requests'));
  assert.ok(alert.connections['Insert Ledger'].main[0].some(c => c.node === 'Format Push'), 'the push still runs');
  assert.deepStrictEqual(alert.connections['Factory Requests'].main[0].map(c => c.node), ['Send to Factory']);
  const send = node('Send to Factory');
  assert.strictEqual(send.credentials.httpHeaderAuth.name, 'factory-intake-token');
  assert.strictEqual(send.parameters.options.response.response.neverError, true, 'a refused request never fails the alert run');
  const fr = JSON.parse(fs.readFileSync(path.join(WF, 'factory-result.json'), 'utf8'));
  const wh = fr.nodes.find(x => x.name === 'Result Webhook');
  assert.strictEqual(wh.parameters.authentication, 'headerAuth');
  assert.strictEqual(wh.credentials.httpHeaderAuth.name, 'factory-intake-token', 'one bearer, both directions');
  assert.strictEqual(fr.nodes.find(x => x.name === 'Format Result').parameters.jsCode, fs.readFileSync(path.join(SRC, 'factory-result-format.js'), 'utf8'));
  const deploy = fs.readFileSync(path.join(ROOT, 'clusters/pi-k3s/fabro/intake/deployment.yaml'), 'utf8');
  assert.ok(deploy.includes(`/webhook/${wh.parameters.path}`), 'the intake posts results to this webhook');
  ok('workflow JSON matches its sources and wiring');
}

// ---------------------------------------------------------------- Factory Requests
{
  const out = run('agent-alert-factory-requests.js', ledger([{ kind: 'report', title: 'r', body: 'b' }, plan(), plan()]));
  assert.strictEqual(out.length, 1, 'a repeated fingerprint is sent once');
  const envelope = out[0].json.body;
  assert.strictEqual(out[0].json.url, 'http://factory-intake.fabro.svc.cluster.local:8080/requests');
  assert.deepStrictEqual(envelope.source, { kind: 'agent', agent: 'ops-investigator', run_id: 'ops-investigator-7f3a' });
  assert.strictEqual(envelope.target, 'pi-cluster-mcp');
  assert.strictEqual(envelope.dedupe_key, sha('ops-investigator|mcp-tool-defect|mcp-homelab/McpTool/get_tailscale_status'));
  assert.deepStrictEqual(Object.keys(envelope.problem), ['found', 'evidence', 'proposed_change', 'verify']);
  ok('a tool-defect plan becomes one intake request');

  const none = (outputs, o) => assert.deepStrictEqual(run('agent-alert-factory-requests.js', ledger(outputs, o)), []);
  none([plan({ fingerprint: { rule: 'rbac-wildcard', resource: 'mcp-homelab/McpTool/x' } })]);
  none([plan({ fingerprint: { rule: 'mcp-tool-defect', resource: 'mcp-homelab/McpTool/bad name' } })]);
  none([plan({ fingerprint: { rule: 'mcp-tool-defect', resource: 'agents/Deployment/x' } })]);
  none([plan({ plan: { ...plan().plan, proposed_change: '  ' } })]);
  none([plan()], { agent: 'sec-researcher' });
  none([plan()], { run_id: undefined });
  ok('other rules, unaccepted resources, other agents and no-change plans are not sent');

  const odd = run('agent-alert-factory-requests.js', ledger([plan()], { run_id: 'run.with:colon' }))[0].json.body;
  assert.ok(!('run_id' in odd.source), 'a run id the intake would refuse is left out, not sent');
  const big = run('agent-alert-factory-requests.js', ledger([plan({ plan: { ...plan().plan, evidence: 'é'.repeat(9000) } })]))[0].json.body;
  assert.ok(Buffer.byteLength(big.problem.evidence) <= 8000, 'clipped under the intake cap, by bytes');
  ok('run ids and long sections are made acceptable to the intake');
}

// ---------------------------------------------------------------- golden: n8n builds exactly the contract's envelope
{
  const g = contract('golden/agent-plan.json');
  const out = run('agent-alert-factory-requests.js', g.ledger);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].json.url, g.url);
  assert.deepStrictEqual(out[0].json.body, g.envelope, 'Factory Requests output must equal golden/agent-plan.json (the factory proves the intake accepts it)');
  ok('Factory Requests builds the golden agent envelope');
}

// ---------------------------------------------------------------- factory-result
{
  const sub = run('factory-result-format.js', { body: { event: 'submitted', title: 'T', origin: 'agent:ops-investigator',
    target: 'pi-cluster-mcp', run_id: 'R1', run_url: 'https://fabro.lab.mtgibbs.dev/runs/R1' } })[0].json;
  assert.strictEqual(sub.priority, '2');
  assert.strictEqual(sub.click, 'https://fabro.lab.mtgibbs.dev/runs/R1');
  const fin = run('factory-result-format.js', { body: { event: 'finished', title: 'T', origin: 'agent:ops-investigator',
    run_id: 'R1', run_status: 'succeeded', verdict: 'would merge', class: 'A', reasons: [],
    pr: 'https://github.com/mtgibbs/pi-cluster-mcp/pull/9' } })[0].json;
  assert.match(fin.message, /PR \(your review\): https:\/\/github\.com\/mtgibbs\/pi-cluster-mcp\/pull\/9/);
  assert.strictEqual(fin.priority, '4');
  const held = run('factory-result-format.js', { body: { event: 'finished', title: 'T', run_id: 'R2', run_status: 'succeeded',
    verdict: 'spec held', reasons: ['rigor panel raised'], objections: 'scope unclear', pr: 'javascript:alert(1)' } })[0].json;
  assert.match(held.message, /No PR was opened/);
  assert.strictEqual(held.click, '', 'only https links become the click target');
  assert.throws(() => run('factory-result-format.js', { body: { event: 'other' } }));
  ok('factory-result pushes started / finished / held');
}
// ---------------------------------------------------------------- factory-human-request (a person's request)
{
  const hr = JSON.parse(fs.readFileSync(path.join(WF, 'factory-human-request.json'), 'utf8'));
  const node = name => hr.nodes.find(x => x.name === name);
  const wh = node('Request Webhook');
  assert.strictEqual(wh.parameters.authentication, 'headerAuth');
  assert.strictEqual(wh.parameters.responseMode, 'responseNode', 'the caller gets the intake answer back');
  assert.strictEqual(wh.credentials.httpHeaderAuth.name, 'factory-intake-token');
  assert.strictEqual(node('As Human Request').parameters.jsCode, fs.readFileSync(path.join(SRC, 'factory-human-request.js'), 'utf8'));
  assert.strictEqual(node('Intake Answer').parameters.jsCode, fs.readFileSync(path.join(SRC, 'factory-human-response.js'), 'utf8'));
  assert.strictEqual(node('Send to Factory').credentials.httpHeaderAuth.name, 'factory-intake-token');
  assert.strictEqual(node('Send to Factory').parameters.options.response.response.neverError, true);
  const chain = ['Request Webhook', 'As Human Request', 'Send to Factory', 'Intake Answer', 'Respond'];
  chain.slice(0, -1).forEach((a, i) => assert.deepStrictEqual(hr.connections[a].main[0].map(c => c.node), [chain[i + 1]]));
  ok('human-request workflow JSON matches its sources and wiring');

  const req = { v: 1, target: 'pi-cluster-mcp', dedupe_key: sha('human|pi-cluster-mcp|x'), title: 'get_subtitle_history fails on HTML',
    severity: 'low', problem: { found: 'BAZARR_ERROR Unexpected token <', proposed_change: 'call the JSON API' },
    source: { kind: 'agent', agent: 'ops-investigator', run_id: 'r1', ref: 'https://github.com/mtgibbs/pi-cluster-mcp/issues/31' }, junk: 1 };
  const out = run('factory-human-request.js', { body: req })[0].json;
  assert.deepStrictEqual(out.body.source, { kind: 'human', ref: 'https://github.com/mtgibbs/pi-cluster-mcp/issues/31' },
    'a person cannot pose as an agent');
  assert.ok(!('junk' in out.body));
  assert.strictEqual(out.url, 'http://factory-intake.fabro.svc.cluster.local:8080/requests');
  assert.throws(() => run('factory-human-request.js', { body: [] }));
  const hg = contract('golden/human-request.json');
  const hout = run('factory-human-request.js', { body: hg.body })[0].json;
  assert.strictEqual(hout.url, hg.url);
  assert.deepStrictEqual(hout.body, hg.envelope, 'factory-request output must equal golden/human-request.json');
  ok('a person\'s request goes in as human, exactly as the golden envelope');

  const ans = j => run('factory-human-response.js', j)[0].json;
  assert.deepStrictEqual(ans({ statusCode: 202, body: { state: 'parked' } }), { status: 202, state: 'parked' });
  assert.strictEqual(ans({ error: 'ECONNREFUSED' }).status, 502);
  ok('the intake answer and status code go back to the caller');
}
console.log(`${n} passed`);

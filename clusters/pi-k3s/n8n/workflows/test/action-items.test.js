// Offline tests for the parents' action-item pushes (action-items-ntfy.json) and the
// dues/due fix. Synthetic rows only. Node only for the code-node half; pass --sql to also
// run the workflow's real SQL against a throwaway postgres:16-alpine container (needs docker).
// Run: node clusters/pi-k3s/n8n/workflows/test/action-items.test.js [--sql]
const fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process');
const WF = path.resolve(__dirname, '..');
const wf = f => JSON.parse(fs.readFileSync(path.join(WF, f), 'utf8'));
const src = f => fs.readFileSync(path.join(WF, 'src', f), 'utf8');
const node = (w, name) => w.nodes.find(n => n.name === name);
const run = (code, rows, nodes = {}) => {
  const items = rows.map(json => ({ json }));
  const $ = name => ({ first: () => ({ json: nodes[name] }), all: () => [].concat(nodes[name]).map(json => ({ json })) });
  return new Function('$input', '$', code)({ all: () => items, first: () => items[0] }, $);
};
let n = 0;
const ok = name => { n++; console.log('ok', name); };

const ai = wf('action-items-ntfy.json');
const code = src('action-items-push.js');
const row = (o = {}) => ({ mode: 'morning', done_button: false, id: 7, type: 'due', title: 'Field trip form',
  student: 'rory', amount: null, due_local: '2026-12-18T00:00', due_day: '2026-12-18', today: '2026-12-14', ...o });

// ---- workflow JSON embeds the readable sources
for (const name of ['Build Morning Pushes', 'Build New Pushes']) assert.strictEqual(node(ai, name).parameters.jsCode, code, name);
assert.strictEqual(node(wf('inbound-mail.json'), 'Parse Records').parameters.jsCode, src('parse-records.js'));
ok('workflow JSON embeds src/*.js verbatim');

// ---- wiring
{
  const im = wf('inbound-mail.json');
  assert.strictEqual(im.connections['Cleanup'].main[0][0].node, 'Notify Action Items');
  const ping = node(im, 'Notify Action Items');
  assert.ok(ping.parameters.url.endsWith('/webhook/' + node(ai, 'New Items').parameters.path));
  assert.strictEqual(ping.onError, 'continueRegularOutput', 'a failed ping must not fail intake');
  // The public tunnel passes ^/webhook/inbound-mail.* — these must never match it.
  for (const w of ai.nodes.filter(x => x.type.endsWith('.webhook'))) assert.ok(!w.parameters.path.startsWith('inbound-mail'));
  const acl = fs.readFileSync(path.resolve(WF, '../../ntfy/deployment.yaml'), 'utf8');
  assert.ok(acl.includes('ntfy access family "actions-*" rw'), 'ntfy ACL must grant the topics this publishes to');
  ok('inbound-mail pings the new-items webhook; topics are granted');
}

// ---- empty in, nothing out (no spam)
assert.deepStrictEqual(run(code, []), []);
ok('no rows -> no push');

// ---- a new item: one push per parent, Done acks as that parent and can never toggle back
{
  const out = run(code, [row({ mode: 'new', done_button: true, amount: '$25' })]).map(i => i.json);
  assert.deepStrictEqual(out.map(o => o.topic), ['actions-matt', 'actions-julia']);
  assert.strictEqual(out[0].message, '[Rory] Field trip form — Fri 12/18 ($25)');
  const [done, view] = out[1].actions;
  assert.deepStrictEqual(JSON.parse(done.body), { item_id: 7, person: 'julia', seen: true });
  assert.strictEqual(done.method, 'POST');
  assert.ok(done.url.startsWith('https://board.lab.mtgibbs.dev/'), 'ack goes through the LAN board proxy; no token in the push');
  assert.ok(!JSON.stringify(out).match(/token/i));
  assert.strictEqual(view.action, 'view');
  ok('new item -> per-parent push with an idempotent Done');
}
// ---- with a minted token the Done button goes to the public link and names no item or person
{
  const T = 'ab'.repeat(32);
  const out = run(code, [row({ mode: 'new', done_button: true, done_tokens: { matt: T, julia: 'not-a-token' } })]).map(i => i.json);
  const m = out[0].actions[0], j = out[1].actions[0];
  assert.strictEqual(m.url, 'https://n8n-hook.mtgibbs.dev/webhook/action-done');
  assert.deepStrictEqual(JSON.parse(m.body), { token: T });
  assert.ok(j.url.startsWith('https://board.lab.mtgibbs.dev/'), 'a malformed token falls back to the LAN ack');
  ok('minted token -> public Done link; bad token -> LAN fallback');
}

// ---- morning: one digest per parent, Done pushes only for claimed (due-now) rows, missing work summarized
{
  const rows = [
    row({ id: 1, title: 'Overdue fee', due_day: '2026-12-13', due_local: '2026-12-13T00:00', done_button: true, amount: '$10' }),
    row({ id: 2, title: 'Picture day', type: 'event', student: 'both', due_day: '2026-12-14', due_local: '2026-12-14T08:30', done_button: true }),
    row({ id: 3 }),
    row({ id: 4, title: 'Bring a sleeping bag', due_local: null, due_day: null, student: 'unknown' }),
    row({ id: 5, type: 'missing', title: 'Essay', student: 'ronin' }),
    row({ id: 6, type: 'missing', title: 'Lab', student: 'ronin' }),
  ];
  const out = run(code, rows).map(i => i.json);
  const digest = out.filter(o => o.title === 'School: 4 to do');
  assert.strictEqual(digest.length, 2);
  assert.deepStrictEqual(digest[0].message.split('\n'), [
    '• OVERDUE: [Rory] Overdue fee — Sun 12/13 ($10)',
    '• TODAY: [Both kids] Picture day — Mon 12/14, 8:30 AM',
    '• [Rory] Field trip form — Fri 12/18',
    '• Bring a sleeping bag — no date',
    '• [Ronin] 2 missing assignments in Canvas',
  ]);
  assert.strictEqual(digest[0].actions.length, 1, 'the digest has no Done button');
  const singles = out.filter(o => o.actions.length === 2);
  assert.deepStrictEqual(singles.map(o => [o.topic, o.title, JSON.parse(o.actions[0].body).item_id]), [
    ['actions-matt', 'Overdue (Rory)', 1], ['actions-julia', 'Overdue (Rory)', 1],
    ['actions-matt', 'Due now (Both kids)', 2], ['actions-julia', 'Due now (Both kids)', 2],
  ]);
  assert.ok(singles.every(o => o.priority === 4));
  ok('morning -> digest + Done pushes for due-now items; missing work is a count');
}

// ---- only missing work
{
  const out = run(code, [row({ type: 'missing', student: 'rory' })]).map(i => i.json);
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[0].title, 'School: missing work');
  ok('only missing work -> digest, no Done');
}

// ---- cap + hostile title
{
  const many = Array.from({ length: 15 }, (_, i) => row({ id: 100 + i, title: 'Item ' + i }));
  const d = run(code, many)[0].json.message.split('\n');
  assert.strictEqual(d.length, 13);
  assert.strictEqual(d[12], '…and 3 more on the board');
  const evil = run(code, [row({ mode: 'new', title: 'Line one\nTitle: spoof\r\n' + 'x'.repeat(300) })])[0].json;
  assert.ok(!/[\r\n]/.test(evil.message) && evil.message.length < 160);
  ok('digest is capped; titles are one line and bounded');
}

// ---- dues -> due at the write, and every reader accepts both for old rows
{
  const nodes = { 'Inbound Mail Webhook': { body: { messageId: '<m1@example.test>', envelopeTo: 'intake@example.test' } } };
  const llm = [{ choices: [{ message: { content: JSON.stringify([
    { type: 'dues', title: 'Yearbook', dueAt: '2026-12-18', student: 'rory', actionRequired: true, amount: '$25' },
    { type: 'event', title: 'Concert', dueAt: '2026-12-19', student: 'both', actionRequired: false }]) } }] }];
  const recs = run(src('parse-records.js'), llm, nodes).map(i => i.json);
  assert.deepStrictEqual(recs.map(r => r.type), ['due', 'event']);
  assert.ok(recs[0].item_key.includes('|due|'));
  for (const [f, names] of [['reminders-ntfy.json', ['Ronin due-soon', 'Rory due-soon']], ['calendar-ics.json', ['Ronin rows', 'Rory rows']]]) {
    for (const name of names) {
      const q = node(wf(f), name).parameters.query;
      assert.ok(q.includes("type IN ('event','due','dues')") && q.includes("CASE WHEN type = 'dues' THEN 'due'"), `${f} ${name}`);
    }
  }
  assert.ok(!node(wf('reminders-ntfy.json'), 'Ronin due-soon').parameters.query.includes('due_at >= now()'),
    'an all-day item due today is stored at 00:00Z and must not be dropped at 7am');
  ok('dues is stored as due; reminders and ICS read both');
}

// ---- the real SQL, against a throwaway Postgres (opt-in)
if (process.argv.includes('--sql')) {
  const name = 'action-items-sqltest-' + process.pid;
  const sh = (cmd, input) => cp.execSync(cmd, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  const psql = sql => sh(`docker exec -i ${name} psql -U postgres -v ON_ERROR_STOP=1 -At -F '|'`, sql).trim();
  sh(`docker run -d --rm --name ${name} -e POSTGRES_PASSWORD=x postgres:16-alpine`);
  try {
    // The image starts a temporary server for init, then restarts: wait for 3 answers in a row.
    for (let i = 0, up = 0; i < 80 && up < 3; i++) { try { psql('SELECT 1;'); up++; } catch (e) { up = 0; } cp.execSync('sleep 0.5'); }
    psql(`CREATE TABLE intake_items (id BIGSERIAL PRIMARY KEY, received_at TIMESTAMPTZ NOT NULL DEFAULT now(), type TEXT,
      title TEXT, due_at TIMESTAMPTZ, student TEXT, action_required BOOLEAN, amount TEXT,
      source_hint TEXT, source_subject TEXT, source_msg_id TEXT);`);
    psql(node(ai, 'Ensure Tables (new)').parameters.query);
    // today is computed in SQL, so seed relative to it. due dates are stored as 00:00Z of the local day.
    const day = k => `(((now() AT TIME ZONE 'America/New_York')::date + ${k})::timestamp AT TIME ZONE 'UTC')`;
    psql(`INSERT INTO intake_items (id, type, title, due_at, student, action_required, received_at) VALUES
      (1,'dues','due today',${day(0)},'rory',true, now()),
      (2,'due','due in 5d',${day(5)},'rory',true, now()),
      (3,'event','no action',${day(1)},'both',false, now()),
      (4,'due','acked',${day(1)},'ronin',true, now()),
      (5,'due','too far',${day(20)},'ronin',true, now()),
      (6,'due','long gone',${day(-5)},'ronin',true, now() - interval '9 days'),
      (7,'event','undated fresh',NULL,'both',true, now() - interval '3 days'),
      (8,'event','undated stale',NULL,'both',true, now() - interval '30 days'),
      (9,'missing','essay',${day(-10)},'ronin',true, now()),
      (10,'assignment','kid homework',${day(1)},'ronin',true, now()),
      (11,'info','fyi',NULL,'both',true, now()),
      (12,'due','overdue 1d',${day(-1)},'rory',true, now() - interval '3 days'),
      (13,'due','acked by kid only',${day(1)},'ronin',true, now() - interval '3 days');
      INSERT INTO board_acks (item_id, person) VALUES (4,'julia'), (13,'ronin');`);
    const ids = out => out.split('\n').filter(Boolean).map(l => l.split('|'));
    const NEW = node(ai, 'New Rows').parameters.query, MORN = node(ai, 'Morning Rows').parameters.query;

    const n1 = ids(psql(NEW));
    assert.deepStrictEqual(n1.map(r => +r[2]).sort((a, b) => a - b), [1, 2], 'new = fresh, open, not missing');
    assert.strictEqual(n1.find(r => r[2] === '1')[3], 'due', 'dues reads back as due');
    assert.strictEqual(psql(NEW), '', 'a second ping pushes nothing');

    const m1 = ids(psql(MORN));
    assert.deepStrictEqual(m1.map(r => +r[2]).sort((a, b) => a - b), [1, 2, 7, 9, 12, 13]);
    const chased = r => r.filter(x => x[1] === 't').map(x => +x[2]).sort((a, b) => a - b);
    assert.deepStrictEqual(chased(m1), [1, 12, 13], 'Done pushes: overdue, today, tomorrow; never missing work');
    assert.strictEqual(m1.filter(r => r[3] !== 'missing')[0][2], '12', 'soonest first');
    const m2 = ids(psql(MORN));
    assert.strictEqual(m2.length, 6, 'a re-run still lists everything open');
    assert.deepStrictEqual(chased(m2), [], 'but sends each Done push once a day');

    // Public Done link: each claimed item has one token per parent; a token marks only its
    // own item for its own parent, an unknown token marks nothing, and it is idempotent.
    const done = node(JSON.parse(fs.readFileSync(path.join(__dirname, '../action-item-done.json'), 'utf8')), 'Mark Done').parameters.query;
    const mark = tok => psql(done.replace(/\$1/g, `'${tok}'`));
    assert.strictEqual(psql(`SELECT count(*), count(DISTINCT token), min(length(token)) FROM action_item_tokens WHERE item_id = 12;`), '2|2|64');
    const tk = psql(`SELECT token FROM action_item_tokens WHERE item_id = 12 AND person = 'julia';`);
    assert.strictEqual(mark('f'.repeat(64)), 'f', 'unknown token');
    assert.strictEqual(mark(tk), 't'); assert.strictEqual(mark(tk), 't', 'second tap is still ok');
    assert.strictEqual(psql(`SELECT person FROM board_acks WHERE item_id = 12;`), 'julia');
    assert.strictEqual(psql(`SELECT count(*) FROM board_acks;`), '3', 'nothing else was marked');
    psql(`DELETE FROM board_acks WHERE item_id = 12;`);
    ok('sql: public Done token marks one item for one parent');

    // Done button: set, never toggle. The board's toggle is unchanged.
    const ack = (id, who, seen) => psql(node(wf('ack-api.json'), 'Toggle Ack').parameters.query
      .replace(/\$1/g, id).replace(/\$2/g, `'${who}'`).replace(/\$3/g, `'${seen}'`)).split('\n').pop();
    assert.strictEqual(ack(1, 'matt', 'true'), '1|matt|t');
    assert.strictEqual(ack(1, 'matt', 'true'), '1|matt|t', 'second Done tap keeps it closed');
    assert.strictEqual(psql(`SELECT count(*) FROM board_acks WHERE item_id = 1;`), '1');
    assert.ok(!ids(psql(MORN)).some(r => r[2] === '1'), 'acked by a parent -> gone from the chase');
    assert.strictEqual(ack(2, 'julia', 'false'), '2|julia|t');
    assert.strictEqual(ack(2, 'julia', 'false'), '2|julia|f', 'board toggle still toggles');

    for (const [f, nm] of [['reminders-ntfy.json', 'Rory due-soon'], ['calendar-ics.json', 'Rory rows']]) {
      const out = psql(node(wf(f), nm).parameters.query);
      assert.ok(out.includes('due today'), `${f}: a dues row due today is returned`);
      assert.ok(!out.includes('|dues|'), `${f}: and reads as due`);
    }
    ok('real SQL on postgres:16 (window, acks, idempotent claims, set-not-toggle, dues)');
  } finally { try { sh(`docker rm -f ${name}`); } catch (e) {} }
}

console.log(`\n${n} checks passed`);

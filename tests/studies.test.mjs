import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { createServer } from '../backend/dist/server.js';
import { listen } from './helpers.mjs';

// Studies, claims (knowledge) and areas, and the move from ideas and findings; synthetic data.
async function open(t, directory) {
  const server = await createServer(directory);
  t.after(() => server.app.close());
  const call = async (name, payload, status = 200) => {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/tools/' + name,
      payload,
    });
    assert.equal(response.statusCode, status, name + ': ' + response.body);
    return response.json();
  };
  return { server, call };
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'randl-studies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const opened = await open(t, directory);
  await opened.server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name: 'seed',
    state: 'finished',
  });
  return { directory, ...opened };
}
/** A run with its config (W&B layout), job type and history. */
async function run(server, name, { config = {}, rows = [], state = 'finished', jobType } = {}) {
  await server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name,
    displayName: name,
    ...(jobType ? { jobType } : {}),
    config: Object.fromEntries(Object.entries(config).map(([key, value]) => [key, { value }])),
  });
  // A run with history ends as its SDK ends it: with the last history it sends.
  if (rows.length)
    await server.db.call('ingest', 'e/p/' + name, {
      files: {
        'wandb-history.jsonl': { offset: 0, content: rows.map((row) => JSON.stringify(row)) },
      },
      complete: state === 'finished',
    });
  else await server.db.call('upsert', { entity: 'e', project: 'p', name, state });
}
const returns = (values) =>
  values.map((value, i) => ({ _step: i, update: i * 100, 'eval/return': value }));

test('ideas and findings become studies and claims at startup, once and losing nothing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-studies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let server = await createServer(directory);
  await server.db.call('upsert', { entity: 'e', project: 'p', name: 'seed', state: 'finished' });
  await server.app.close();
  // The ledger as the release before studies kept it: findings with topics, finding versions,
  // ideas, and plans naming ideas, as that release's plan_save wrote them.
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.exec(`
    DROP TABLE claims; DROP TABLE claim_versions; DROP TABLE studies; DROP TABLE study_versions;
    CREATE TABLE findings(project TEXT NOT NULL,id TEXT NOT NULL,topic TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL,citations TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'null',version INTEGER NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,deleted REAL,PRIMARY KEY(project,id));
    CREATE TABLE finding_versions(project TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,record TEXT NOT NULL,by TEXT NOT NULL,time REAL NOT NULL,PRIMARY KEY(project,id,version));
    CREATE TABLE ideas(project TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,id));
  `);
  const finding = raw.prepare(
    'INSERT INTO findings(project,id,topic,title,body,status,citations,source,version,created,updated,by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const citations = JSON.stringify([{ run: 'e/p/seed', update: 100 }]),
    source = JSON.stringify({ document: 'handbook', lines: [1, 3] });
  finding.run(
    'e/p',
    'width',
    'Model/width',
    'Width helps',
    'Text',
    'finding',
    citations,
    source,
    2,
    10,
    20,
    'curator',
  );
  finding.run(
    'e/p',
    'lr',
    'Optimizer',
    'High rates fail',
    'Text',
    'ruled_out',
    '[]',
    'null',
    1,
    11,
    11,
    'bob',
  );
  // An id reused after a delete: the version before its creation was the earlier claim's.
  finding.run('e/p', 'reused', '', 'Reused', 'Text', 'finding', '[]', 'null', 2, 50, 60, 'dan');
  const findingVersion = raw.prepare(
    'INSERT INTO finding_versions(project,id,version,record,by,time) VALUES(?,?,?,?,?,?)',
  );
  findingVersion.run('e/p', 'reused', 1, '{}', 'old', 5);
  findingVersion.run('e/p', 'reused', 2, '{}', 'eve', 50);
  const oldVersion = {
    project: 'e/p',
    id: 'width',
    topic: 'Model/width',
    status: 'finding',
    version: 1,
  };
  raw
    .prepare('INSERT INTO finding_versions(project,id,version,record,by,time) VALUES(?,?,?,?,?,?)')
    .run('e/p', 'width', 1, JSON.stringify(oldVersion), 'alice', 10);
  const ideas = {
    open1: {
      record: {
        title: 'A wider floor',
        hypothesis: 'A wider floor finds the heading.',
        evidence: 'The log-std sits on the floor.\n\n- every run',
        prerequisites: 'After the comparison.',
        waits_on: [
          { kind: 'run', id: 'e/p/seed' },
          { kind: 'finding', id: 'width' },
        ],
        priority: 'high',
        status: 'open',
        plan: null,
        draft: { from_plan: 'x', host: 'k', slot: 'k_1', change: 'kept' },
        source: { document: 'notes', lines: [4, 5] },
      },
      created: 30,
      updated: 40,
      by: 'ann',
    },
    prom: {
      record: { title: 'Promoted', status: 'promoted', plan: 'v1', waits_on: [], priority: 'low' },
      created: 31,
      updated: 41,
      by: 'ann',
    },
    // An idea as an early version stored it: no priority, hypothesis or notes.
    drop: { record: { title: 'Dropped', status: 'dropped' }, created: 32, updated: 42, by: '' },
  };
  for (const [id, idea] of Object.entries(ideas))
    raw
      .prepare('INSERT INTO ideas(project,id,record,created,updated,by) VALUES(?,?,?,?,?,?)')
      .run('e/p', id, JSON.stringify(idea.record), idea.created, idea.updated, idea.by);
  raw
    .prepare('INSERT INTO planned_runs(project,id,record,created,updated,by) VALUES(?,?,?,?,?,?)')
    .run(
      'e/p',
      'v1',
      JSON.stringify({
        name: 'v1',
        queue: 1,
        after: null,
        status: 'planned',
        source: null,
        idea: 'prom',
      }),
      5,
      5,
      '',
    );
  // Every key that release's plan_save wrote, the idea between binding and claim.
  raw
    .prepare('INSERT INTO planned_runs(project,id,record,created,updated,by) VALUES(?,?,?,?,?,?)')
    .run(
      'e/p',
      'v2',
      JSON.stringify({
        name: 'v2',
        hypothesis: 'h',
        change: 'c',
        baseline: null,
        rule: 'r',
        queue: 2,
        after: null,
        status: 'cancelled',
        source: null,
        estimated_hours: 3,
        config_yaml: 'a: 1\n',
        resources: { gpus: 1, same_host: true },
        idea: 'open1',
        events: [{ at: 6, status: 'cancelled', by: 'me' }],
      }),
      6,
      6,
      'me',
    );
  raw.close();

  let { server: reopened, call } = await open(t, directory);
  const { studies } = await call('studies_list', { project: 'e/p' });
  assert.deepEqual(
    studies.map((study) => [study.id, study.status, study.priority, study.version]),
    [
      ['prom', 'active', 'low', 1],
      ['open1', 'backlog', 'high', 1],
      ['drop', 'parked', 'medium', 1],
    ],
  );
  const { study, versions, waits_on } = await call('study_get', { project: 'e/p', id: 'open1' });
  assert.deepEqual(
    {
      title: study.title,
      hypothesis: study.hypothesis,
      notes: study.notes,
      waits_on: study.waits_on,
      draft: study.draft,
      source: study.source,
      outcome: study.outcome,
      area: study.area,
      created: study.created,
      updated: study.updated,
      by: study.by,
    },
    {
      title: 'A wider floor',
      hypothesis: 'A wider floor finds the heading.',
      notes:
        '## Evidence\n\nThe log-std sits on the floor.\n\n- every run\n\n## Prerequisites\n\nAfter the comparison.',
      waits_on: [
        { kind: 'run', id: 'e/p/seed' },
        { kind: 'claim', id: 'width' },
      ],
      // The stale host and slot are dropped from the draft, as from plans.
      draft: { from_plan: 'x', change: 'kept' },
      source: { document: 'notes', lines: [4, 5] },
      outcome: null,
      area: '',
      created: 30,
      updated: 40,
      by: 'ann',
    },
  );
  assert.deepEqual(versions, [{ version: 1, by: 'ann', time: 40 }]);
  assert.deepEqual(
    waits_on.map((item) => [item.kind, item.label, item.met]),
    [
      ['run', 'seed', true],
      ['claim', 'Width helps', true],
    ],
  );
  assert.equal(study.ready, true);
  // The plan names its study; its idea is gone.
  const plan = (await call('plans_list', { project: 'e/p' })).plans.find(
    (item) => item.id === 'v1',
  );
  assert.deepEqual([plan.study, 'idea' in plan], ['prom', false]);
  // A plan moved over is stored as plan_save stores it: saving it unchanged changes nothing.
  assert.equal((await call('plan_save', { project: 'e/p', id: 'v2' })).status, 'unchanged');
  // Findings became claims: topics kept as legacy topics, the first author (who wrote the
  // earliest version) as created_by, else the last.
  const { claims } = await call('knowledge_list', { project: 'e/p' });
  assert.deepEqual(
    claims.map((claim) => [
      claim.id,
      claim.status,
      claim.area,
      claim.legacy_topic,
      claim.created_by,
      claim.validity,
    ]),
    [
      ['reused', 'established', '', '', 'eve', 'current'],
      ['width', 'established', '', 'Model/width', 'alice', 'current'],
      ['lr', 'ruled_out', '', 'Optimizer', 'bob', 'current'],
    ],
  );
  const width = await call('claim_get', { project: 'e/p', id: 'width' });
  assert.deepEqual(width.claim.citations, [{ run: 'e/p/seed', update: 100 }]);
  assert.deepEqual(width.claim.source, { document: 'handbook', lines: [1, 3] });
  assert.deepEqual(
    width.versions.map((item) => item.record),
    [oldVersion],
    'versions are history',
  );
  // The first version of each study keeps the whole idea.
  const check = new Database(join(directory, 'randl.sqlite3'), { readonly: true });
  const dump = () =>
    Object.fromEntries(
      ['claims', 'claim_versions', 'studies', 'study_versions', 'planned_runs'].map((table) => [
        table,
        check.prepare(`SELECT * FROM ${table} ORDER BY project,id`).all(),
      ]),
    );
  for (const [id, idea] of Object.entries(ideas)) {
    const row = check.prepare('SELECT record FROM study_versions WHERE id=? AND version=1').get(id);
    assert.deepEqual(JSON.parse(row.record).migrated_from, {
      project: 'e/p',
      id,
      ...idea.record,
      created: idea.created,
      updated: idea.updated,
      by: idea.by,
    });
  }
  const tables = () =>
    check.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all();
  for (const gone of ['ideas', 'findings', 'finding_versions'])
    assert.ok(!tables().includes(gone), gone);
  const before = dump();
  // A second start finds nothing to move.
  await reopened.app.close();
  ({ server: reopened, call } = await open(t, directory));
  await call('studies_list', { project: 'e/p' });
  assert.deepEqual(dump(), before);
  check.close();
  // A finding kept fewer versions than its number (lr is at 1 with none kept, width at 2 with
  // one): the next version passes both, so the number read before an edit is stale after it.
  for (const [id, version] of [
    ['lr', 1],
    ['width', 2],
  ]) {
    const saved = await call('claim_save', { project: 'e/p', id, body: 'Edited', version });
    assert.equal(saved.claim.version, version + 1, id);
    assert.equal(
      (await call('claim_save', { project: 'e/p', id, body: 'Again', version }, 409)).code,
      'CLAIM_CONFLICT',
      id,
    );
  }
});

test('tables an earlier release recreated after the move stop startup while they hold rows', async (t) => {
  const { directory, server, call } = await fixture(t);
  await call('study_save', { project: 'e/p', id: 's1', title: 'A study' });
  await call('claim_save', { project: 'e/p', id: 'c1', title: 'A claim', body: 'B' });
  await server.app.close();
  // That release creates its tables at startup and writes findings and ideas into them.
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.exec(`
    CREATE TABLE findings(project TEXT NOT NULL,id TEXT NOT NULL,topic TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL,citations TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'null',version INTEGER NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,deleted REAL,PRIMARY KEY(project,id));
    CREATE TABLE finding_versions(project TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,record TEXT NOT NULL,by TEXT NOT NULL,time REAL NOT NULL,PRIMARY KEY(project,id,version));
    CREATE TABLE ideas(project TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,id));
  `);
  raw
    .prepare('INSERT INTO findings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)')
    .run('e/p', 'f1', '', 'Logged since', 'B', 'finding', '[]', 'null', 1, 1, 1, 'old');
  raw.close();
  const tables = () => {
    const check = new Database(join(directory, 'randl.sqlite3'), { readonly: true });
    try {
      return check
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .pluck()
        .all();
    } finally {
      check.close();
    }
  };
  await assert.rejects(
    createServer(directory),
    /The table findings holds 1 rows beside claims.*Restore the snapshot taken before the migration/,
  );
  // Nothing was dropped or moved.
  for (const table of ['findings', 'finding_versions', 'ideas'])
    assert.ok(tables().includes(table), table);
  const edit = new Database(join(directory, 'randl.sqlite3'));
  edit.exec('DELETE FROM findings');
  edit
    .prepare('INSERT INTO ideas VALUES(?,?,?,?,?,?)')
    .run('e/p', 'i1', JSON.stringify({ title: 'Idea since', status: 'open' }), 1, 1, '');
  edit.close();
  await assert.rejects(createServer(directory), /The table ideas holds 1 rows beside studies/);
  const versions = new Database(join(directory, 'randl.sqlite3'));
  versions.exec(
    "DELETE FROM ideas; INSERT INTO finding_versions VALUES('e/p','f1',1,'{}','old',1)",
  );
  versions.close();
  await assert.rejects(
    createServer(directory),
    /The table finding_versions holds 1 rows beside claim_versions/,
  );
  const clear = new Database(join(directory, 'randl.sqlite3'));
  clear.exec('DELETE FROM finding_versions');
  clear.close();
  // Empty, they are only what that release created, and go.
  const { call: again } = await open(t, directory);
  for (const table of ['findings', 'finding_versions', 'ideas'])
    assert.ok(!tables().includes(table), table);
  assert.deepEqual(
    (await again('studies_list', { project: 'e/p' })).studies.map((study) => study.id),
    ['s1'],
  );
  assert.deepEqual(
    (await again('knowledge_list', { project: 'e/p' })).claims.map((claim) => claim.id),
    ['c1'],
  );
});

test('an unreadable idea stops the move and names its project and id', async (t) => {
  const { directory, server } = await fixture(t);
  await server.app.close();
  for (const record of ['{not json', '[1]']) {
    const raw = new Database(join(directory, 'randl.sqlite3'));
    raw.exec(`
      DROP TABLE IF EXISTS studies; DROP TABLE IF EXISTS study_versions; DROP TABLE IF EXISTS ideas;
      CREATE TABLE ideas(project TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,id));
    `);
    const idea = raw.prepare('INSERT INTO ideas VALUES(?,?,?,?,?,?)');
    idea.run('e/p', 'fine', JSON.stringify({ title: 'Fine', status: 'open' }), 1, 1, '');
    idea.run('e/p', 'broken', record, 1, 1, '');
    raw.close();
    await assert.rejects(
      createServer(directory),
      /The idea broken of project e\/p has an unreadable record/,
      record,
    );
    // Nothing moved.
    const check = new Database(join(directory, 'randl.sqlite3'), { readonly: true });
    assert.deepEqual(check.prepare('SELECT id FROM ideas ORDER BY id').pluck().all(), [
      'broken',
      'fine',
    ]);
    assert.ok(
      !check.prepare("SELECT name FROM sqlite_master WHERE name='studies'").get(),
      'no studies table',
    );
    check.close();
  }
});

test('a study gathers its runs and compares its arms with its baseline', async (t) => {
  const { server, call } = await fixture(t);
  await call('project_lineage_settings_update', { id: 'e/p', metric: 'eval/return', window: 2 });
  await call('study_save', {
    project: 'e/p',
    id: 's1',
    title: 'Learning rate',
    status: 'active',
    baseline: 'e/p/seed',
    waits_on: [{ kind: 'study', id: 'gone' }],
  });
  await call('study_save', { project: 'e/p', id: 's2', title: 'Other' });
  const rl = (lr, dir) => ({ rl: { lr, checkpoint: { save_dir: dir } } });
  await run(server, 'base', { config: rl(1, '/a'), rows: returns([1, 2, 3]) });
  await call('study_save', { project: 'e/p', id: 's1', baseline: 'e/p/base' });
  // One logs the study; one carries out a plan of the study; two are attached by hand.
  await run(server, 'by-lineage', {
    config: { ...rl(2, '/b'), lineage: { study: 's1' } },
    rows: returns([4, 6]),
  });
  await call('plan_save', { project: 'e/p', id: 'p1', study: 's1' });
  await run(server, 'by-plan', {
    config: { ...rl(1, '/c'), lineage: { plan: 'p1' } },
    state: 'running',
  });
  await call('plan_save', { project: 'e/p', id: 'queued', study: 's1' });
  await run(server, 'eval-probe', { jobType: 'diagnostic' });
  await run(server, 'extra', { config: rl(3, '/d') });
  await call('study_attach', {
    project: 'e/p',
    id: 's1',
    runs: ['e/p/eval-probe', 'e/p/extra'],
    note: 'see',
  });
  // An unknown run is refused; attaching again changes nothing.
  assert.equal(
    (await call('study_attach', { project: 'e/p', id: 's1', runs: ['e/p/nope'] }, 404)).code,
    'RUN_NOT_FOUND',
  );
  assert.equal(
    (await call('study_attach', { project: 'e/p', id: 's1', runs: ['e/p/eval-probe'] })).status,
    'unchanged',
  );

  let got = await call('study_get', { project: 'e/p', id: 's1' });
  assert.deepEqual(
    got.arms.map((arm) => [arm.id, arm.role, arm.via, arm.plan, arm.note]),
    [
      ['e/p/base', 'baseline', [], null, null],
      ['e/p/by-lineage', 'arm', ['lineage'], null, null],
      ['e/p/by-plan', 'arm', ['plan'], 'p1', null],
      ['e/p/eval-probe', 'evidence', ['attached'], null, 'see'],
      ['e/p/extra', 'arm', ['attached'], null, 'see'],
    ],
  );
  const arm = (id) => got.arms.find((item) => item.id === id);
  // Recent means over the lineage window (2); the differences pair the arm's last two points
  // (updates 0 and 100) with the baseline's at the same updates (1 and 2).
  assert.deepEqual(arm('e/p/base').values, { 'eval/return': 2.5 });
  assert.deepEqual(arm('e/p/by-lineage').values, { 'eval/return': 5 });
  assert.deepEqual(arm('e/p/by-lineage').deltas, {
    'eval/return': { value: 3.5, at: 100, baseline: 1.5 },
  });
  assert.deepEqual(arm('e/p/base').deltas, { 'eval/return': null });
  assert.deepEqual(arm('e/p/by-plan').deltas, { 'eval/return': null });
  // The checkpoint folder is an ignored key, so only the rate counts as a change.
  assert.deepEqual(arm('e/p/by-lineage').changes, {
    count: 1,
    items: [{ key: 'rl.lr', from: 1, to: 2 }],
  });
  assert.deepEqual(arm('e/p/by-plan').changes, { count: 0, items: [] });
  assert.deepEqual(arm('e/p/base').changes, { count: 0, items: [] });
  assert.equal(arm('e/p/by-lineage').progress, 100);
  assert.deepEqual(got.metrics, ['eval/return']);
  assert.deepEqual(
    got.plans.map((plan) => [plan.id, plan.position]),
    [['queued', 1]],
  );
  assert.deepEqual(got.waits_on, [
    { kind: 'study', id: 'gone', label: 'gone', state: 'missing', met: false },
  ]);
  assert.deepEqual(got.study.activity, { running: 1, queued: 1, arms: 3, finished: 2 });
  assert.deepEqual(
    [
      got.study.ready,
      got.study.needs_verdict,
      got.study.baseline_name,
      got.study.metrics_effective,
    ],
    [false, false, 'base', ['eval/return']],
  );
  // Pinned metrics replace the lineage metric.
  await call('study_save', { project: 'e/p', id: 's1', metrics: ['update', 'eval/return'] });
  got = await call('study_get', { project: 'e/p', id: 's1' });
  assert.deepEqual(arm('e/p/by-lineage').values, { update: 50, 'eval/return': 5 });

  // The lineage graph knows each run's study: logged, else its plan's.
  const graph = await call('project_lineage', { id: 'e/p' });
  const study = (id) => graph.nodes.find((node) => node.id === id).study;
  assert.deepEqual(['e/p/by-lineage', 'e/p/by-plan', 'e/p/extra'].map(study), ['s1', 's1', null]);
  // The list narrows to the studies a run belongs to, its baseline included.
  const listed = async (filter) =>
    (await call('studies_list', { project: 'e/p', ...filter })).studies.map((item) => item.id);
  assert.deepEqual(await listed({ run: 'e/p/base' }), ['s1']);
  assert.deepEqual(await listed({ run: 'e/p/seed' }), []);
  assert.deepEqual(await listed({ status: 'backlog' }), ['s2']);
  const { primary_metric } = await call('studies_list', { project: 'e/p' });
  assert.equal(primary_metric, 'eval/return');

  // Once nothing runs or waits, an active study needs its verdict.
  await call('plan_save', { project: 'e/p', id: 'queued', status: 'cancelled' });
  await server.db.call('upsert', { entity: 'e', project: 'p', name: 'by-plan', state: 'finished' });
  await call('study_save', {
    project: 'e/p',
    id: 'gone',
    title: 'Gone',
    status: 'concluded',
    outcome: 'adopted',
  });
  const summary = (await call('studies_list', { project: 'e/p' })).studies.find(
    (item) => item.id === 's1',
  );
  assert.deepEqual(summary.activity, { running: 0, queued: 0, arms: 3, finished: 3 });
  assert.deepEqual([summary.ready, summary.needs_verdict], [true, true]);
  // Detaching takes a run out again.
  await call('study_attach', { project: 'e/p', id: 's1', runs: ['e/p/extra'], remove: true });
  got = await call('study_get', { project: 'e/p', id: 's1' });
  assert.ok(!got.arms.some((item) => item.id === 'e/p/extra'));
});

test('a plan names its study without touching its claim, and plan_claim passes it on', async (t) => {
  const { server, call } = await fixture(t);
  await call('study_save', { project: 'e/p', id: 's1', title: 'One' });
  await call('study_save', { project: 'e/p', id: 's2', title: 'Two' });
  assert.equal(
    (await call('plan_save', { project: 'e/p', id: 'p', study: 'nope' }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  await call('gpus_save', { project: 'e/p', host: 'h', gpus: [0], memory_gb: 24 });
  await call('plan_save', { project: 'e/p', id: 'p', study: 's1', queue: 1 });
  const claimed = await call('plan_claim', {
    project: 'e/p',
    host: 'h',
    free_gpus: [0],
    by: 'agent',
  });
  assert.equal(claimed.plan.study, 's1');
  const read = async () =>
    (await call('plans_list', { project: 'e/p' })).plans.find((plan) => plan.id === 'p');
  const before = await read();
  assert.equal(before.status, 'started');
  await call('plan_save', { project: 'e/p', id: 'p', study: 's2', by: 'me' });
  const after = await read();
  for (const key of ['claim', 'allocation', 'events', 'status', 'run'])
    assert.deepEqual(after[key], before[key], key);
  assert.equal(after.study, 's2');
  // Once its run carries it out, a new study still leaves the rest as it was.
  await run(server, 'p-run', { config: { lineage: { plan: 'p' } }, state: 'running' });
  const started = await read();
  assert.deepEqual([started.status, started.run], ['started', 'e/p/p-run']);
  await call('plan_save', { project: 'e/p', id: 'p', study: 's1', by: 'me' });
  const moved = await read();
  for (const key of ['claim', 'allocation', 'events', 'status', 'run', 'binding'])
    assert.deepEqual(moved[key], started[key], key);
  assert.equal(moved.study, 's1');
  // A run bound to a plan by its name belongs to the plan's study too.
  await call('plan_save', { project: 'e/p', id: 'q', name: 'q-run', study: 's1' });
  await run(server, 'q-run');
  const arms = (await call('study_get', { project: 'e/p', id: 's1' })).arms;
  assert.deepEqual(
    arms.map((arm) => [arm.id, arm.via, arm.plan]),
    [
      ['e/p/p-run', ['plan'], 'p'],
      ['e/p/q-run', ['plan'], 'q'],
    ],
  );
  await call('plan_save', { project: 'e/p', id: 'p', study: 's2' });
  await call('plan_save', { project: 'e/p', id: 'waiting', study: 's2' });
  // A deleted study stays named by its plans, and the timeline's planned bars carry it.
  await call('study_delete', { project: 'e/p', id: 's2' });
  await call('plan_save', { project: 'e/p', id: 'p', name: 'renamed' });
  assert.equal((await read()).study, 's2');
  const timeline = await call('project_occupancy', { project: 'e/p' });
  assert.equal(timeline.bars.find((bar) => bar.plan === 'waiting').study, 's2');
});

test('a resumed run stays in the study of the plan it first carried out', async (t) => {
  const { server, call } = await fixture(t);
  for (const id of ['s1', 's2']) await call('study_save', { project: 'e/p', id, title: id });
  await call('gpus_save', { project: 'e/p', host: 'h', gpus: [0], memory_gb: 24 });
  await call('plan_save', { project: 'e/p', id: 'p1', study: 's1' });
  await run(server, 'r', { config: { lineage: { plan: 'p1' } } });
  const plan = async (id) =>
    (await call('plans_list', { project: 'e/p' })).plans.find((item) => item.id === id);
  assert.deepEqual([(await plan('p1')).status, (await plan('p1')).run], ['done', 'e/p/r']);
  // A plan resuming the run without a study takes the run's: plan_claim hands it to the agent.
  const resumed = await call('plan_save', { project: 'e/p', id: 'p2', resume_run: 'r', queue: 1 });
  assert.equal(resumed.plan.study, 's1');
  const claimed = await call('plan_claim', { project: 'e/p', host: 'h', free_gpus: [0], by: 'a' });
  assert.deepEqual([claimed.plan.id, claimed.plan.study], ['p2', 's1']);
  await call('plan_save', { project: 'e/p', id: 'p2', status: 'cancelled' });
  // The plan editor sends null for no study, which inherits too; saving null again afterwards
  // leaves the plan without one, also when saved once more.
  const p3 = await call('plan_save', {
    project: 'e/p',
    id: 'p3',
    resume_run: 'e/p/r',
    study: null,
  });
  assert.equal(p3.plan.study, 's1');
  await call('plan_save', { project: 'e/p', id: 'p3', study: null });
  await call('plan_save', { project: 'e/p', id: 'p3', hypothesis: 'h', study: null });
  assert.equal((await plan('p3')).study ?? null, null);
  // A plan whose resume_run changes to a run of a study takes it then.
  await call('plan_save', { project: 'e/p', id: 'p6', study: null });
  assert.equal(
    (await call('plan_save', { project: 'e/p', id: 'p6', resume_run: 'r' })).plan.study,
    's1',
  );
  await call('plan_save', { project: 'e/p', id: 'p6', status: 'cancelled' });
  // The run resumes under a plan of another study: it belongs to both, each arm showing the
  // study's own plan, while the lineage graph gives the study of the plan it logs.
  await call('plan_save', { project: 'e/p', id: 'p4', resume_run: 'r', study: 's2' });
  await server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name: 'r',
    config: { lineage: { value: { plan: 'p4' } } },
    state: 'running',
  });
  const [p1, p4] = [await plan('p1'), await plan('p4')];
  assert.deepEqual([p1.status, p1.run, p4.status, p4.run], ['done', 'e/p/r', 'started', 'e/p/r']);
  const arms = async (id) =>
    (await call('study_get', { project: 'e/p', id })).arms.map((arm) => [
      arm.id,
      arm.via,
      arm.plan,
    ]);
  assert.deepEqual(await arms('s1'), [['e/p/r', ['plan'], 'p1']]);
  assert.deepEqual(await arms('s2'), [['e/p/r', ['plan'], 'p4']]);
  assert.deepEqual(
    (await call('studies_list', { project: 'e/p', run: 'e/p/r' })).studies
      .map((study) => study.id)
      .sort(),
    ['s1', 's2'],
  );
  const node = async () =>
    (await call('project_lineage', { id: 'e/p' })).nodes.find((item) => item.id === 'e/p/r');
  assert.equal((await node()).study, 's2');
  // Logging a plan without a study, it keeps the study of the plan bound to it.
  await call('plan_save', { project: 'e/p', id: 'p4', study: null });
  assert.equal((await node()).study, 's1');
  assert.deepEqual(await arms('s1'), [['e/p/r', ['plan'], 'p1']]);
  // A logged study comes first.
  await server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name: 'r',
    config: { lineage: { value: { plan: 'p4', study: 's2' } } },
  });
  assert.equal((await node()).study, 's2');
  assert.deepEqual(
    (await call('plan_save', { project: 'e/p', id: 'p5', resume_run: 'r' })).plan.study,
    's2',
  );
});

test('the lineage graph binds plans as plans_list does, from the runs it read', async (t) => {
  const { server, call } = await fixture(t);
  await call('study_save', { project: 'e/p', id: 's1', title: 'S' });
  await call('plan_save', { project: 'e/p', id: 'named', name: 'by-name', study: 's1' });
  await call('plan_save', { project: 'e/p', id: 'logged', study: 's1' });
  // Neither run has been seen by a plans read before the graph is drawn.
  await run(server, 'by-name', { state: 'running' });
  await run(server, 'by-plan', { config: { lineage: { plan: 'logged' } } });
  const graph = await call('project_lineage', { id: 'e/p' });
  const study = (id) => graph.nodes.find((node) => node.id === id).study;
  assert.deepEqual(
    [study('e/p/by-name'), study('e/p/by-plan'), study('e/p/seed')],
    ['s1', 's1', null],
  );
  // The plans were brought up to date as plans_list would, so it finds nothing left to change.
  const stored = (await call('plans_list', { project: 'e/p' })).plans.map(
    ({ id, status, run, binding, events, updated }) => ({
      id,
      status,
      run,
      binding,
      events,
      updated,
    }),
  );
  assert.deepEqual(
    stored.map(({ id, status, run, binding }) => [id, status, run, binding ?? null]),
    [
      ['named', 'started', 'e/p/by-name', null],
      ['logged', 'done', 'e/p/by-plan', 'lineage'],
    ],
  );
  await call('project_lineage', { id: 'e/p' });
  assert.deepEqual(
    (await call('plans_list', { project: 'e/p' })).plans.map(
      ({ id, status, run, binding, events, updated }) => ({
        id,
        status,
        run,
        binding,
        events,
        updated,
      }),
    ),
    stored,
  );
});

test('a run attached twice is attached once', async (t) => {
  const { directory, server, call } = await fixture(t);
  await run(server, 'other');
  const saved = await call('study_save', {
    project: 'e/p',
    id: 's',
    runs: [
      { run: 'e/p/seed', note: 'first' },
      { run: 'e/p/other' },
      { run: 'e/p/seed', note: 'again' },
    ],
  });
  assert.deepEqual(saved.study.runs, [{ run: 'e/p/seed', note: 'first' }, { run: 'e/p/other' }]);
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', runs: saved.study.runs })).status,
    'unchanged',
  );
  // A study stored with a repeat lists the run once, as first attached.
  const raw = new Database(join(directory, 'randl.sqlite3'));
  const record = JSON.parse(raw.prepare("SELECT record FROM studies WHERE id='s'").pluck().get());
  record.runs.push({ run: 'e/p/seed', note: 'stored twice' });
  raw.prepare("UPDATE studies SET record=? WHERE id='s'").run(JSON.stringify(record));
  raw.close();
  const { arms, study } = await call('study_get', { project: 'e/p', id: 's' });
  assert.deepEqual(
    arms.map((arm) => [arm.id, arm.via, arm.note]),
    [
      ['e/p/seed', ['attached'], 'first'],
      ['e/p/other', ['attached'], null],
    ],
  );
  assert.equal(study.activity.arms, 2);
});

test('a claim is never replaced through a chain that leads back to it', async (t) => {
  const { call } = await fixture(t);
  for (const id of ['a', 'b', 'c'])
    await call('claim_save', { project: 'e/p', id, title: id, body: id });
  await call('claim_save', { project: 'e/p', id: 'a', superseded_by: 'b' });
  await call('claim_save', { project: 'e/p', id: 'b', superseded_by: 'c' });
  for (const [id, by] of [
    ['b', 'a'],
    ['c', 'a'],
  ]) {
    const refused = await call('claim_save', { project: 'e/p', id, superseded_by: by }, 400);
    assert.equal(refused.code, 'CLAIM_SUPERSEDE_CYCLE', id);
  }
  // claim_supersede is refused the same way, and leaves both claims as they were.
  const before = (await call('claim_get', { project: 'e/p', id: 'c' })).claim;
  assert.equal(
    (await call('claim_supersede', { project: 'e/p', id: 'c', new_id: 'a', title: 'A2' }, 400))
      .code,
    'CLAIM_SUPERSEDE_CYCLE',
  );
  assert.deepEqual((await call('claim_get', { project: 'e/p', id: 'c' })).claim, before);
  assert.equal((await call('claim_get', { project: 'e/p', id: 'a' })).claim.title, 'a');
  // Cleared, a superseded claim holds again; another validity stays as it is.
  const cleared = await call('claim_save', { project: 'e/p', id: 'a', superseded_by: null });
  assert.deepEqual([cleared.claim.superseded_by, cleared.claim.validity], [null, 'current']);
  await call('claim_save', { project: 'e/p', id: 'b', validity: 'historical' });
  const kept = await call('claim_save', { project: 'e/p', id: 'b', superseded_by: null });
  assert.deepEqual([kept.claim.superseded_by, kept.claim.validity], [null, 'historical']);
  // A stale version of the replaced claim refuses the whole step; the new claim's recipe run
  // can be given.
  assert.equal(
    (
      await call(
        'claim_supersede',
        { project: 'e/p', id: 'c', new_id: 'd', title: 'D', body: 'D', version: 0 },
        409,
      )
    ).code,
    'CLAIM_CONFLICT',
  );
  assert.equal(
    (await call('claim_get', { project: 'e/p', id: 'd' }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  const done = await call('claim_supersede', {
    project: 'e/p',
    id: 'c',
    new_id: 'd',
    title: 'D',
    body: 'D',
    version: before.version,
    recipe_run: 'e/p/seed',
  });
  assert.deepEqual([done.claim.recipe_run, done.superseded.superseded_by], ['e/p/seed', 'd']);
});

test('study saves are versioned, refuse stale versions and need an outcome to conclude', async (t) => {
  const { directory, server, call } = await fixture(t);
  const created = await call('study_save', { project: 'e/p', id: 's', title: 'S', by: 'me' });
  assert.deepEqual(
    [created.status, created.study.version, created.study.status],
    ['created', 1, 'backlog'],
  );
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', title: 'S' })).status,
    'unchanged',
  );
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', notes: 'x', version: 0 }, 409)).code,
    'STUDY_CONFLICT',
  );
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', status: 'concluded' }, 400)).code,
    'STUDY_OUTCOME_REQUIRED',
  );
  const concluded = await call('study_save', {
    project: 'e/p',
    id: 's',
    status: 'concluded',
    outcome: 'ruled_out',
    decision: 'Not worth it.',
    version: 1,
  });
  assert.deepEqual([concluded.study.version, concluded.study.outcome], [2, 'ruled_out']);
  // Leaving concluded clears the outcome.
  const reopened = await call('study_save', { project: 'e/p', id: 's', status: 'active' });
  assert.deepEqual([reopened.study.outcome, reopened.study.decision], [null, 'Not worth it.']);
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', area: 'Nowhere' }, 400)).code,
    'AREA_UNKNOWN',
  );
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', baseline: 'e/p/nope' }, 404)).code,
    'RUN_NOT_FOUND',
  );
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', title: 'T', dryRun: true })).status,
    'updated',
  );
  const { versions } = await call('study_get', { project: 'e/p', id: 's' });
  assert.deepEqual(
    versions.map((item) => item.version),
    [3, 2, 1],
  );
  // Deleting keeps the versions: the id saved again continues them.
  await call('study_delete', { project: 'e/p', id: 's' });
  assert.equal(
    (await call('study_get', { project: 'e/p', id: 's' }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  assert.equal((await call('study_save', { project: 'e/p', id: 's' })).study.version, 4);
  // A record numbered past its kept versions: the next version passes both.
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.prepare("UPDATE studies SET version=9 WHERE id='s'").run();
  raw.close();
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', notes: 'n', version: 9 })).study.version,
    10,
  );
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', notes: 'm', version: 9 }, 409)).code,
    'STUDY_CONFLICT',
  );
  const audited = (await server.db.call('auditList')).map((entry) => entry.tool);
  assert.deepEqual(
    audited.filter((tool) => tool.startsWith('study_')),
    ['study_save', 'study_save', 'study_delete', 'study_save', 'study_save', 'study_save'],
  );
});

test('areas rename everywhere and are not removed while in use', async (t) => {
  const { call } = await fixture(t);
  await call('project_areas_update', { id: 'e/p', areas: ['Model', 'Data'] });
  assert.deepEqual((await call('project_areas_get', { id: 'e/p' })).areas, ['Model', 'Data']);
  assert.equal(
    (await call('project_areas_update', { id: 'e/p', areas: ['Model', 'Data'] })).status,
    'unchanged',
  );
  // Untrimmed and repeated names are refused by the schema.
  await call('project_areas_update', { id: 'e/p', areas: [' Model'] }, 400);
  await call('project_areas_update', { id: 'e/p', areas: ['A', 'A'] }, 400);
  await call('study_save', { project: 'e/p', id: 's', area: 'Model' });
  await call('claim_save', { project: 'e/p', id: 'c', title: 'C', area: 'Model' });
  await call('claim_save', { project: 'e/p', id: 'd', title: 'D', area: 'Model' });
  const used = await call('project_areas_update', { id: 'e/p', areas: ['Data'] }, 409);
  assert.deepEqual(
    [used.code, used.params],
    ['AREA_IN_USE', { area: 'Model', studies: 1, claims: 2 }],
  );
  assert.equal(
    (await call('project_areas_update', { id: 'e/p', rename: { from: 'Nope', to: 'X' } }, 400))
      .code,
    'AREA_UNKNOWN',
  );
  const dry = await call('project_areas_update', {
    id: 'e/p',
    rename: { from: 'Model', to: 'Policy' },
    dryRun: true,
  });
  assert.deepEqual([dry.areas, dry.dryRun], [['Policy', 'Data'], true]);
  assert.deepEqual((await call('project_areas_get', { id: 'e/p' })).areas, ['Model', 'Data']);
  const renamed = await call('project_areas_update', {
    id: 'e/p',
    rename: { from: 'Model', to: 'Policy' },
    by: 'me',
  });
  assert.deepEqual(renamed.renamed, { from: 'Model', to: 'Policy', studies: 1, claims: 2 });
  assert.deepEqual(renamed.areas, ['Policy', 'Data']);
  const study = (await call('study_get', { project: 'e/p', id: 's' })).study;
  assert.deepEqual([study.area, study.version], ['Policy', 2]);
  const claim = (await call('claim_get', { project: 'e/p', id: 'c' })).claim;
  assert.deepEqual([claim.area, claim.version, claim.by], ['Policy', 2, 'me']);
  // Renaming onto an existing area merges them.
  const merged = await call('project_areas_update', {
    id: 'e/p',
    rename: { from: 'Data', to: 'Policy' },
  });
  assert.deepEqual(merged.areas, ['Policy']);
  // An area nothing uses can go.
  await call('project_areas_update', { id: 'e/p', areas: ['Policy', 'Spare'] });
  assert.equal(
    (await call('project_areas_update', { id: 'e/p', areas: ['Policy'] })).status,
    'updated',
  );
});

test('claims supersede each other, record the recipe and filter by validity, area, run and study', async (t) => {
  const { server, call } = await fixture(t);
  await call('project_areas_update', { id: 'e/p', areas: ['Model', 'Data'] });
  await call('study_save', { project: 'e/p', id: 'width', title: 'Width' });
  // Without a recipe a claim records none; with one, the recipe of its day.
  const first = await call('claim_save', {
    project: 'e/p',
    id: 'wide',
    title: 'Wide helps',
    area: 'Model',
    study_id: 'width',
    citations: [{ run: 'e/p/seed' }],
  });
  assert.equal(first.claim.recipe_run, null);
  await call('recipe_set', { project: 'e/p', run: 'e/p/seed', reason: 'best' });
  assert.equal(
    (await call('claim_save', { project: 'e/p', id: 'data', title: 'D', area: 'Data' })).claim
      .recipe_run,
    'e/p/seed',
  );
  assert.equal(
    (await call('claim_save', { project: 'e/p', id: 'x', study_id: 'nope' }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  assert.equal(
    (await call('claim_save', { project: 'e/p', id: 'x', superseded_by: 'nope' }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  assert.equal(
    (await call('claim_supersede', { project: 'e/p', id: 'wide', new_id: 'wide' }, 400)).code,
    'CLAIM_SUPERSEDE_SELF',
  );
  // A new claim needs its title and body.
  await call('claim_supersede', { project: 'e/p', id: 'wide', new_id: 'wider' }, 400);
  const request = {
    project: 'e/p',
    id: 'wide',
    new_id: 'wider',
    title: 'Wider helps more',
    body: 'B',
    by: 'me',
  };
  assert.deepEqual(await call('claim_supersede', { ...request, dryRun: true }), {
    status: 'superseded',
    dryRun: true,
  });
  assert.equal(
    (await call('claim_get', { project: 'e/p', id: 'wider' }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  const done = await call('claim_supersede', request);
  assert.equal(done.status, 'superseded');
  // The new claim takes the old one's area and study; each names the other.
  assert.deepEqual(
    [
      done.claim.area,
      done.claim.study_id,
      done.claim.status,
      done.claim.validity,
      done.claim.supersedes,
    ],
    ['Model', 'width', 'established', 'current', ['wide']],
  );
  assert.deepEqual(
    [done.superseded.superseded_by, done.superseded.validity, done.superseded.version],
    ['wider', 'superseded', 2],
  );
  assert.equal((await call('claim_supersede', request)).status, 'unchanged');
  const ids = async (filter) =>
    (await call('knowledge_list', { project: 'e/p', ...filter })).claims.map((claim) => claim.id);
  assert.deepEqual(await ids({}), ['data', 'wider', 'wide']);
  assert.deepEqual(await ids({ validity: 'current' }), ['data', 'wider']);
  assert.deepEqual(await ids({ validity: 'superseded' }), ['wide']);
  assert.deepEqual(await ids({ area: 'Data' }), ['data']);
  assert.deepEqual(await ids({ study: 'width' }), ['wider', 'wide']);
  assert.deepEqual(await ids({ run: 'e/p/seed' }), ['wide']);
  assert.deepEqual(await ids({ status: 'ruled_out' }), []);
  // Setting superseded_by directly makes a claim superseded unless validity is given.
  const historical = await call('claim_save', {
    project: 'e/p',
    id: 'data',
    superseded_by: 'wider',
    validity: 'historical',
  });
  assert.deepEqual(
    [historical.claim.validity, historical.claim.superseded_by],
    ['historical', 'wider'],
  );
  assert.deepEqual((await call('claim_get', { project: 'e/p', id: 'wider' })).claim.supersedes, [
    'data',
    'wide',
  ]);
  // The study lists the claims made from it.
  assert.deepEqual((await call('study_get', { project: 'e/p', id: 'width' })).claims, [
    { id: 'wider', title: 'Wider helps more', status: 'established', validity: 'current' },
    { id: 'wide', title: 'Wide helps', status: 'established', validity: 'superseded' },
  ]);
  const audited = (await server.db.call('auditList')).map((entry) => entry.tool);
  assert.equal(audited.filter((tool) => tool === 'claim_supersede').length, 1);
});

test('studies and claims list by last change or creation, newest or oldest first', async (t) => {
  const { call } = await fixture(t);
  await call('project_areas_update', { id: 'e/p', areas: ['Model', 'Data'] });
  // Created in the order a, b, c; then a is edited, so it changed last. Saves within one
  // millisecond would tie, so each waits a little.
  const save = async (name, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return call(name, { project: 'e/p', ...payload });
  };
  await save('study_save', { id: 'a', title: 'A', status: 'backlog', priority: 'low' });
  await save('study_save', { id: 'b', title: 'B', status: 'active' });
  await save('study_save', { id: 'c', title: 'C', status: 'backlog', priority: 'high' });
  await save('study_save', { id: 'a', title: 'A again' });
  const studies = async (filter) =>
    (await call('studies_list', { project: 'e/p', ...filter })).studies.map((study) => study.id);
  assert.deepEqual(await studies({}), ['b', 'c', 'a']);
  assert.deepEqual(await studies({ sort: 'updated' }), ['a', 'c', 'b']);
  assert.deepEqual(await studies({ sort: 'updated', order: 'asc' }), ['b', 'c', 'a']);
  assert.deepEqual(await studies({ sort: 'created' }), ['c', 'b', 'a']);
  assert.deepEqual(await studies({ sort: 'created', order: 'asc' }), ['a', 'b', 'c']);
  assert.deepEqual(await studies({ sort: 'created', status: 'backlog' }), ['c', 'a']);
  // order alone keeps the list's own order.
  assert.deepEqual(await studies({ order: 'asc' }), ['b', 'c', 'a']);
  await call('studies_list', { project: 'e/p', sort: 'title' }, 400);

  for (const [id, area] of [
    ['x', 'Model'],
    ['y', 'Data'],
    ['z', 'Model'],
  ])
    await save('claim_save', { id, title: id, body: id, area });
  await save('claim_save', { id: 'x', body: 'x again' });
  const claims = async (filter) =>
    (await call('knowledge_list', { project: 'e/p', ...filter })).claims.map((claim) => claim.id);
  assert.deepEqual(await claims({}), ['y', 'z', 'x']);
  assert.deepEqual(await claims({ sort: 'updated' }), ['x', 'z', 'y']);
  assert.deepEqual(await claims({ sort: 'created' }), ['z', 'y', 'x']);
  assert.deepEqual(await claims({ sort: 'created', order: 'asc' }), ['x', 'y', 'z']);
  assert.deepEqual(await claims({ sort: 'updated', area: 'Model' }), ['x', 'z']);
  await call('knowledge_list', { project: 'e/p', sort: 'created', order: 'up' }, 400);
});

test('randl areas, studies and knowledge from the command line', async (t) => {
  const { server } = await fixture(t);
  const url = await listen(server);
  const cli = async (...args) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          ['backend/dist/cli.js', ...args, '--url', url],
          {
            env: { ...process.env, RANDL_API_KEY: '' },
          },
        )
      ).stdout,
    );
  await cli('areas', 'set', '--project', 'e/p', '--areas', 'Model,Data');
  assert.deepEqual(
    (await cli('areas', 'set', '--project', 'e/p', '--rename', 'Data=Inputs', '--by', 'me')).areas,
    ['Model', 'Inputs'],
  );
  assert.deepEqual((await cli('areas', 'get', '--project', 'e/p')).areas, ['Model', 'Inputs']);
  const saved = await cli(
    'studies',
    'save',
    '--project',
    'e/p',
    '--id',
    's1',
    '--title',
    'Width',
    '--area',
    'Model',
    '--priority',
    'high',
    '--metrics',
    'eval/return',
    '--notes',
    'Living notes.',
    '--json',
    JSON.stringify({ hypothesis: 'Wider is better.' }),
  );
  assert.deepEqual(
    [
      saved.study.area,
      saved.study.priority,
      saved.study.metrics,
      saved.study.notes,
      saved.study.hypothesis,
    ],
    ['Model', 'high', ['eval/return'], 'Living notes.', 'Wider is better.'],
  );
  await cli(
    'studies',
    'attach',
    '--project',
    'e/p',
    '--id',
    's1',
    '--runs',
    'e/p/seed',
    '--note',
    'base',
  );
  assert.deepEqual(
    (await cli('studies', 'list', '--project', 'e/p', '--run', 'e/p/seed')).studies.map(
      (study) => study.id,
    ),
    ['s1'],
  );
  await cli('studies', 'detach', '--project', 'e/p', '--id', 's1', '--runs', 'e/p/seed');
  assert.deepEqual((await cli('studies', 'get', '--project', 'e/p', '--id', 's1')).study.runs, []);
  await cli(
    'knowledge',
    'save',
    '--project',
    'e/p',
    '--id',
    'c1',
    '--title',
    'T',
    '--body',
    'B',
    '--study',
    's1',
  );
  const superseded = await cli(
    'knowledge',
    'supersede',
    '--project',
    'e/p',
    '--id',
    'c1',
    '--new-id',
    'c2',
    '--title',
    'T2',
    '--body',
    'B2',
  );
  assert.deepEqual([superseded.claim.id, superseded.claim.study_id], ['c2', 's1']);
  assert.deepEqual(
    (await cli('knowledge', 'list', '--project', 'e/p', '--validity', 'all')).claims.map(
      (claim) => claim.id,
    ),
    ['c2', 'c1'],
  );
  assert.deepEqual(
    (await cli('knowledge', 'list', '--project', 'e/p', '--validity', 'superseded')).claims.map(
      (claim) => claim.id,
    ),
    ['c1'],
  );
  assert.deepEqual(
    (
      await cli('knowledge', 'list', '--project', 'e/p', '--sort', 'created', '--order', 'asc')
    ).claims.map((claim) => claim.id),
    ['c1', 'c2'],
  );
  assert.deepEqual(
    (await cli('studies', 'list', '--project', 'e/p', '--sort', 'updated')).studies.map(
      (study) => study.id,
    ),
    ['s1'],
  );
  await cli('studies', 'delete', '--project', 'e/p', '--id', 's1');
  assert.deepEqual((await cli('studies', 'list', '--project', 'e/p')).studies, []);
  // An unknown or missing action is refused with the actions there are, and supersede refuses
  // the flags it has no use for.
  const fails = async (...args) => {
    const error = await cli(...args).then(
      () => assert.fail('expected ' + args.join(' ') + ' to fail'),
      (failure) => failure,
    );
    return error.stderr.trim();
  };
  assert.equal(
    await fails('studies', 'show', '--project', 'e/p'),
    'Unknown studies action: show; use one of list, get, save, attach, detach, panel, delete',
  );
  assert.equal(
    await fails('knowledge', '--project', 'e/p'),
    'randl knowledge needs an action; use one of list, get, save, supersede, panel, delete',
  );
  assert.match(await fails('areas', 'rename', '--project', 'e/p'), /use one of get, set$/);
  const supersede = ['knowledge', 'supersede', '--project', 'e/p', '--id', 'c2', '--new-id', 'c3'];
  assert.equal(
    await fails(...supersede, '--title', 'T3', '--body', 'B3', '--validity', 'historical'),
    'knowledge supersede does not take --validity',
  );
  // --version is the replaced claim's; --recipe-run reaches the new claim.
  assert.match(
    await fails(...supersede, '--title', 'T3', '--body', 'B3', '--version', '7'),
    /changed since it was read/,
  );
  const version = (await cli('knowledge', 'get', '--project', 'e/p', '--id', 'c2')).claim.version;
  const third = await cli(
    ...supersede,
    '--title',
    'T3',
    '--body',
    'B3',
    '--version',
    String(version),
    '--recipe-run',
    'e/p/seed',
  );
  assert.deepEqual([third.claim.recipe_run, third.superseded.validity], ['e/p/seed', 'superseded']);
  // Without --validity every validity is listed.
  assert.deepEqual(
    (await cli('knowledge', 'list', '--project', 'e/p')).claims.map((claim) => claim.id),
    ['c3', 'c2', 'c1'],
  );
  // A summary, and report charts saved and removed one at a time.
  assert.equal(
    (await cli('studies', 'save', '--project', 'e/p', '--id', 's2', '--summary', 'Wider helps.'))
      .study.summary,
    'Wider helps.',
  );
  const panelOf = (result) => result.study.panels.map((panel) => [panel.id, panel.metric]);
  await cli(
    'studies',
    'panel',
    'save',
    '--project',
    'e/p',
    '--id',
    's2',
    '--panel-json',
    JSON.stringify({ id: 'ret', plugin: 'line', metric: 'eval/return' }),
  );
  assert.deepEqual(
    panelOf(
      await cli(
        'studies',
        'panel',
        'save',
        '--project',
        'e/p',
        '--id',
        's2',
        '--panel-id',
        'loss',
        '--position',
        '0',
        '--panel-json',
        JSON.stringify({ plugin: 'line', metric: 'train/loss' }),
      ),
    ),
    [
      ['loss', 'train/loss'],
      ['ret', 'eval/return'],
    ],
  );
  assert.deepEqual(
    panelOf(
      await cli(
        'studies',
        'panel',
        'remove',
        '--project',
        'e/p',
        '--id',
        's2',
        '--panel-id',
        'loss',
      ),
    ),
    [['ret', 'eval/return']],
  );
  await cli(
    'knowledge',
    'panel',
    'save',
    '--project',
    'e/p',
    '--id',
    'c3',
    '--panel-json',
    JSON.stringify({ id: 'ret', plugin: 'line', metric: 'eval/return', width: 'full' }),
  );
  assert.deepEqual(
    (await cli('knowledge', 'get', '--project', 'e/p', '--id', 'c3')).claim.panels.map((panel) => [
      panel.id,
      panel.width,
    ]),
    [['ret', 'full']],
  );
  assert.deepEqual(
    (
      await cli(
        'knowledge',
        'panel',
        'remove',
        '--project',
        'e/p',
        '--id',
        'c3',
        '--panel-id',
        'ret',
      )
    ).claim.panels,
    [],
  );
  assert.equal(
    await fails('studies', 'panel', 'move', '--project', 'e/p', '--id', 's2'),
    'Unknown studies panel action: move; use one of save, remove',
  );
  assert.equal(
    await fails('knowledge', 'panel', 'save', '--project', 'e/p', '--id', 'c3'),
    '--panel-json or --panel-file is required',
  );
});

test('a study keeps a summary, report panels and metric options; an old record reads with their defaults', async (t) => {
  const { directory, server, call } = await fixture(t);
  await call('study_save', { project: 'e/p', id: 's', title: 'S' });
  // A record stored before these fields existed.
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.exec(
    "UPDATE studies SET record=json_remove(record,'$.summary','$.panels','$.metric_options')",
  );
  raw.close();
  let got = await call('study_get', { project: 'e/p', id: 's' });
  assert.deepEqual([got.study.summary, got.study.panels, got.study.metric_options], ['', [], {}]);
  const listed = (await call('studies_list', { project: 'e/p' })).studies[0];
  assert.deepEqual([listed.summary, listed.panels, listed.metric_options], ['', [], {}]);
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', title: 'S' })).status,
    'unchanged',
  );

  const report = {
    project: 'e/p',
    id: 's',
    summary: 'Wider **helps** early.',
    metric_options: {
      'eval/return': { goal: 'max', scale: 16, format: 'number' },
      'eval/success': { format: 'percent' },
    },
    panels: [
      {
        id: 'return',
        plugin: 'line',
        metric: 'eval/return',
        runs: ['e/p/seed'],
        width: 'full',
        caption: 'Return by update',
      },
      {
        id: 'rate',
        plugin: 'line',
        metrics: ['eval/success'],
        expressions: [{ name: 'Fails', expression: '1 - ${eval/success}' }],
      },
    ],
  };
  const saved = await call('study_save', report);
  assert.equal(saved.status, 'updated');
  assert.deepEqual(saved.study.summary, report.summary);
  assert.deepEqual(saved.study.metric_options, report.metric_options);
  // Panels are stored as panel_add stores them: metric and title filled, default width.
  assert.deepEqual(saved.study.panels, [
    {
      id: 'return',
      plugin: 'line',
      metric: 'eval/return',
      metrics: ['eval/return'],
      title: 'eval/return',
      settings: {},
      runs: ['e/p/seed'],
      width: 'full',
      caption: 'Return by update',
    },
    {
      id: 'rate',
      plugin: 'line',
      metric: 'eval/success',
      metrics: ['eval/success'],
      title: 'eval/success',
      settings: {},
      expressions: [{ name: 'Fails', expression: '1 - ${eval/success}' }],
      width: 'half',
    },
  ]);
  assert.equal((await call('study_save', report)).status, 'unchanged');
  got = await call('study_get', { project: 'e/p', id: 's' });
  assert.deepEqual(got.study.panels, saved.study.panels);
  assert.equal(got.versions[0].version, saved.study.version);

  // Each panel is checked as panel_add checks a workspace panel.
  const refused = async (panels, status = 400) =>
    call('study_save', { project: 'e/p', id: 's', panels }, status);
  assert.match(
    (await refused([{ id: 'x', plugin: 'nope', metric: 'm' }])).error,
    /not enabled: nope/,
  );
  assert.match(
    (
      await refused([
        { id: 'x', plugin: 'bar', metric: 'm', expressions: [{ name: 'E', expression: '${m}' }] },
      ])
    ).error,
    /does not support computed metrics/,
  );
  assert.match((await refused([{ id: 'x', plugin: 'line' }])).error, /Choose a metric/);
  assert.match(
    (
      await refused([
        { id: 'x', plugin: 'line', metric: 'm' },
        { id: 'x', plugin: 'line', metric: 'n' },
      ])
    ).error,
    /Two panels have the id x/,
  );
  // The schema refuses a malformed id, more than 50 panels and an unknown goal.
  await refused([{ id: '-bad', plugin: 'line', metric: 'm' }]);
  await refused(
    Array.from({ length: 51 }, (_, i) => ({ id: 'p' + i, plugin: 'line', metric: 'm' })),
  );
  await call('study_save', { project: 'e/p', id: 's', metric_options: { m: { goal: 'up' } } }, 400);
  assert.equal(
    (await refused([{ id: 'x', plugin: 'line', metric: 'm', runs: ['e/p/nope'] }], 404)).code,
    'RUN_NOT_FOUND',
  );
  // A disabled plugin, an extension, and an invalid option value.
  await server.app.inject({ method: 'POST', url: '/api/plugins/scatter/disable', payload: {} });
  assert.match(
    (await refused([{ id: 'x', plugin: 'scatter', metric: 'm' }])).error,
    /not enabled: scatter/,
  );
  const extension = await server.plugins.install(
    join(process.cwd(), 'examples/extensions/frame-marks'),
  );
  await server.plugins.change(extension.id, 'enable');
  assert.equal(
    (await refused([{ id: 'x', plugin: extension.id, metric: 'm' }])).code,
    'PLUGIN_NOT_PANEL',
  );
  const bars = await server.plugins.install(
    join(process.cwd(), '.claude/skills/randl-custom-panels/example'),
  );
  await server.plugins.change(bars.id, 'enable');
  const options = (order) => ({
    id: 'bars',
    plugin: bars.id,
    metric: 'm',
    settings: { options: { [bars.id]: { order } } },
  });
  assert.equal((await refused([options('sideways')])).code, 'PLUGIN_OPTION_INVALID');
  assert.equal(
    (await call('study_save', { project: 'e/p', id: 's', panels: [options('name')] })).status,
    'updated',
  );
  // Nothing was saved by the refused writes.
  got = await call('study_get', { project: 'e/p', id: 's' });
  assert.deepEqual(
    got.study.panels.map((panel) => panel.id),
    ['bars'],
  );
});

test('study and claim panels are saved and removed one at a time', async (t) => {
  const { server, call } = await fixture(t);
  await call('study_save', { project: 'e/p', id: 's', title: 'S' });
  const panel = (id, extra = {}) => ({ id, plugin: 'line', metric: 'm', ...extra });
  const save = async (id, extra, position) =>
    await call('study_panel_save', {
      project: 'e/p',
      id: 's',
      panel: panel(id, extra),
      ...(position !== undefined ? { position } : {}),
      by: 'me',
    });
  const order = (result) => result.study.panels.map((item) => item.id);
  await save('a');
  await save('b');
  assert.deepEqual(order(await save('c')), ['a', 'b', 'c']);
  // A replaced panel keeps its place unless a position is given; a new one goes last or there.
  const replaced = await save('a', { title: 'A' });
  assert.deepEqual([order(replaced), replaced.study.panels[0].title], [['a', 'b', 'c'], 'A']);
  assert.deepEqual(order(await save('d', {}, 0)), ['d', 'a', 'b', 'c']);
  assert.deepEqual(order(await save('c', {}, 1)), ['d', 'c', 'a', 'b']);
  assert.equal((await save('b', {}, 50)).status, 'unchanged');
  assert.equal((await save('b', {}, 3)).status, 'unchanged');
  const removed = await call('study_panel_remove', {
    project: 'e/p',
    id: 's',
    panel: 'c',
    by: 'me',
  });
  assert.deepEqual([removed.status, order(removed)], ['updated', ['d', 'a', 'b']]);
  assert.equal(
    (await call('study_panel_remove', { project: 'e/p', id: 's', panel: 'c' })).status,
    'unchanged',
  );
  // Each change is a version; there is no version check.
  const { versions } = await call('study_get', { project: 'e/p', id: 's' });
  assert.deepEqual([versions.length, versions[0].by], [8, 'me']);
  assert.equal(
    (await call('study_panel_save', { project: 'e/p', id: 'gone', panel: panel('a') }, 404)).code,
    'LEDGER_NOT_FOUND',
  );
  assert.match(
    (
      await call(
        'study_panel_save',
        { project: 'e/p', id: 's', panel: { id: 'x', plugin: 'nope', metric: 'm' } },
        400,
      )
    ).error,
    /not enabled/,
  );
  // At most 50 panels.
  await call('study_save', {
    project: 'e/p',
    id: 's',
    panels: Array.from({ length: 50 }, (_, i) => panel('p' + i)),
  });
  assert.match(
    (await call('study_panel_save', { project: 'e/p', id: 's', panel: panel('one-more') }, 400))
      .error,
    /at most 50/,
  );
  // A run is checked only when the report newly shows it, so a deleted one stays and a panel
  // showing it can be copied.
  await run(server, 'kept');
  await call('study_save', {
    project: 'e/p',
    id: 's',
    panels: [panel('runs', { runs: ['e/p/kept'] })],
  });
  await call('runs_update', { ids: ['e/p/kept'], action: 'delete' });
  assert.equal(
    (await save('runs', { runs: ['e/p/kept'], caption: 'Still here' })).status,
    'updated',
  );
  assert.equal((await save('copy', { runs: ['e/p/kept'] })).status, 'updated');
  assert.equal(
    (
      await call(
        'study_panel_save',
        { project: 'e/p', id: 's', panel: panel('runs', { runs: ['e/p/kept', 'e/p/nope'] }) },
        404,
      )
    ).code,
    'RUN_NOT_FOUND',
  );

  // Claims: the same operations, kept in claim versions, inherited by a superseding claim and
  // kept through an area rename.
  await call('project_areas_update', { id: 'e/p', areas: ['Model'] });
  await call('claim_save', {
    project: 'e/p',
    id: 'c',
    title: 'C',
    body: 'B',
    area: 'Model',
    panels: [panel('a')],
  });
  await call('claim_panel_save', { project: 'e/p', id: 'c', panel: panel('b'), position: 0 });
  let claim = await call('claim_get', { project: 'e/p', id: 'c' });
  assert.deepEqual(
    claim.claim.panels.map((item) => item.id),
    ['b', 'a'],
  );
  assert.deepEqual(
    claim.versions[0].record.panels.map((item) => item.id),
    ['b', 'a'],
  );
  assert.equal(
    (await call('claim_panel_save', { project: 'e/p', id: 'c', panel: panel('b') })).status,
    'unchanged',
  );
  assert.deepEqual(
    (await call('claim_panel_remove', { project: 'e/p', id: 'c', panel: 'a' })).claim.panels.map(
      (item) => item.id,
    ),
    ['b'],
  );
  assert.equal(
    (await call('claim_panel_remove', { project: 'e/p', id: 'c', panel: 'a' })).status,
    'unchanged',
  );
  await call('project_areas_update', { id: 'e/p', rename: { from: 'Model', to: 'Policy' } });
  claim = await call('claim_get', { project: 'e/p', id: 'c' });
  assert.deepEqual(
    [claim.claim.area, claim.claim.panels.map((item) => item.id)],
    ['Policy', ['b']],
  );
  const superseded = await call('claim_supersede', {
    project: 'e/p',
    id: 'c',
    new_id: 'c2',
    title: 'C2',
    body: 'B2',
  });
  assert.deepEqual(superseded.claim.panels, claim.claim.panels);
  assert.deepEqual(
    (await call('knowledge_list', { project: 'e/p', sort: 'created', order: 'asc' })).claims.map(
      (item) => [item.id, item.panels.length],
    ),
    [
      ['c', 1],
      ['c2', 1],
    ],
  );
  // A claim saved without panels has none; claim_save replaces the list.
  assert.deepEqual(
    (await call('claim_save', { project: 'e/p', id: 'd', title: 'D', body: 'B' })).claim.panels,
    [],
  );
  assert.deepEqual(
    (await call('claim_save', { project: 'e/p', id: 'c2', panels: [] })).claim.panels,
    [],
  );
});

test('claims gain their panels column once, on a table from before it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-studies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let server = await createServer(directory);
  await server.db.call('upsert', { entity: 'e', project: 'p', name: 'seed', state: 'finished' });
  await server.app.close();
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.exec('ALTER TABLE claims DROP COLUMN panels');
  raw
    .prepare(
      "INSERT INTO claims(project,id,area,title,body,status,validity,citations,source,legacy_topic,created_by,version,created,updated,by) VALUES('e/p','old','','Old','Body','established','current','[]','null','','me',1,1,1,'me')",
    )
    .run();
  raw.close();
  for (let start = 0; start < 2; start++) {
    server = await createServer(directory);
    const { claim } = await server.tools.execute('claim_get', { project: 'e/p', id: 'old' });
    assert.deepEqual([claim.title, claim.panels], ['Old', []]);
    await server.app.close();
  }
  const reopened = new Database(join(directory, 'randl.sqlite3'));
  const columns = reopened
    .prepare("SELECT name FROM pragma_table_info('claims') WHERE name='panels'")
    .all();
  reopened.close();
  assert.equal(columns.length, 1);
});

test('study_get gives each arm its change, result, verdict reason and parent', async (t) => {
  const { server, call } = await fixture(t);
  const rl = (lr, width = 256) => ({ rl: { lr }, model: { width } });
  await run(server, 'base', { config: rl(1) });
  await run(server, 'outsider', { config: rl(5) });
  await server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name: 'r9',
    displayName: 'v9_named',
    state: 'finished',
  });
  await call('study_save', { project: 'e/p', id: 's', baseline: 'e/p/base' });
  await call('plan_save', { project: 'e/p', id: 'p2', study: 's', change: 'Wider network' });
  await call('plan_save', { project: 'e/p', id: 'p3', study: 's' });
  const lineage = (block) => ({ lineage: { study: 's', ...block } });
  await run(server, 'a1', {
    config: {
      ...rl(2),
      ...lineage({
        change: 'Doubles the rate',
        result: 'Learns faster',
        verdict: { status: 'rejected', reason: 'Unstable late' },
        parent: { run_id: 'base', update: 300 },
      }),
    },
  });
  await run(server, 'a2', {
    config: {
      ...rl(2, 512),
      ...lineage({ plan: 'p2', change: 'Not this one', parent: { run_id: 'e/p/a1' } }),
    },
  });
  await run(server, 'a3', {
    config: {
      ...rl(3),
      ...lineage({
        plan: 'p3',
        change: 'From lineage',
        verdict: 'adopted',
        parent: { run_id: 'outsider' },
      }),
    },
  });
  await run(server, 'a4', {
    config: { ...rl(4), ...lineage({ parent: { run_id: 'gone', update: 'late' } }) },
  });
  await run(server, 'a5', { config: { ...rl(4), ...lineage({ parent: { run_id: 'v9_named' } }) } });
  await run(server, 'a6', { config: { ...rl(6), ...lineage({ parent: { run_id: 'a6' } }) } });
  const { arms } = await call('study_get', { project: 'e/p', id: 's' });
  const fields = (id) => {
    const arm = arms.find((item) => item.id === id);
    return [arm.change, arm.result, arm.verdict_reason, arm.parent, arm.parent_changes];
  };
  assert.deepEqual(fields('e/p/base'), [null, null, null, null, null]);
  // A parent that is the baseline gets no parent_changes; its changes are those against it.
  assert.deepEqual(fields('e/p/a1'), [
    'Doubles the rate',
    'Learns faster',
    'Unstable late',
    { id: 'e/p/base', display_name: 'base', update: 300 },
    null,
  ]);
  // The plan's change comes first; a parent that is another arm is diffed against.
  assert.deepEqual(fields('e/p/a2'), [
    'Wider network',
    null,
    null,
    { id: 'e/p/a1', display_name: 'a1', update: null },
    { count: 1, items: [{ key: 'model.width', from: 256, to: 512 }] },
  ]);
  assert.deepEqual(arms.find((item) => item.id === 'e/p/a2').changes, {
    count: 2,
    items: [
      { key: 'model.width', from: 256, to: 512 },
      { key: 'rl.lr', from: 1, to: 2 },
    ],
  });
  // An empty plan change falls back to the run's; a parent outside the study is not diffed.
  assert.deepEqual(fields('e/p/a3'), [
    'From lineage',
    null,
    null,
    { id: 'e/p/outsider', display_name: 'outsider', update: null },
    null,
  ]);
  assert.deepEqual(fields('e/p/a4')[3], { id: null, display_name: 'gone', update: null });
  assert.deepEqual(fields('e/p/a5')[3], { id: 'e/p/r9', display_name: 'v9_named', update: null });
  assert.equal(fields('e/p/a6')[3], null);
});

test('study_get matches each arm with its baseline at the same progress', async (t) => {
  const { server, call } = await fixture(t);
  await call('project_lineage_settings_update', { id: 'e/p', metric: 'eval/return', window: 3 });
  const rows = (updates, value, extra = () => ({})) =>
    updates.map((update, i) => ({
      _step: i,
      update,
      'eval/return': value(update),
      ...extra(update),
    }));
  const range = (from, to, by) =>
    Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, i) => from + i * by);
  // The baseline logs every 100 updates up to 1000, as the square of update / 100.
  await run(server, 'base', { rows: rows(range(0, 1000, 100), (u) => (u / 100) ** 2) });
  await call('study_save', { project: 'e/p', id: 's', baseline: 'e/p/base' });
  const arm = (name, updates, value, extra) =>
    run(server, name, { config: { lineage: { study: 's' } }, rows: rows(updates, value, extra) });
  // Halfway between the baseline's points, and past its last one: the points past 1000 are
  // left out and the last three within it (750, 850, 950) are paired with the line between
  // the baseline's neighbours (56.5, 72.5, 90.5).
  await arm('offset', range(50, 1250, 100), () => 100);
  // On the baseline's own grid: exact matches.
  await arm('aligned', range(0, 1000, 100), (u) => u / 10);
  // Entirely past the baseline's range, though it logged progress 0 before its first metric:
  // nothing to pair.
  await run(server, 'beyond', {
    config: { lineage: { study: 's' } },
    rows: [
      { _step: 0, update: 0 },
      ...range(1100, 1500, 100).map((update, i) => ({ _step: i + 1, update, 'eval/return': 1 })),
    ],
  });
  // Without the progress key: the difference of the recent means.
  await run(server, 'unmarked', {
    config: { lineage: { study: 's' } },
    rows: [5, 6, 7, 8].map((value, i) => ({ _step: i, 'eval/return': value })),
  });
  // Logging the progress key only in other records counts as not logging it: a few hundred
  // records alternate between the two.
  await run(server, 'apart', {
    config: { lineage: { study: 's' } },
    rows: Array.from({ length: 400 }, (_, i) =>
      i % 2 ? { _step: i, 'eval/return': 9 } : { _step: i, update: i * 10 },
    ),
  });
  const { arms } = await call('study_get', { project: 'e/p', id: 's' });
  const delta = (id) => arms.find((item) => item.id === id).deltas['eval/return'];
  const near = (actual, expected) => {
    assert.deepEqual(Object.keys(actual), ['value', 'at', 'baseline']);
    for (const key of Object.keys(expected))
      if (expected[key] === null) assert.equal(actual[key], null, key);
      else
        assert.ok(
          Math.abs(actual[key] - expected[key]) < 1e-9,
          `${key}: ${actual[key]} ≠ ${expected[key]}`,
        );
  };
  near(delta('e/p/offset'), {
    value: 100 - (56.5 + 72.5 + 90.5) / 3,
    at: 950,
    baseline: (56.5 + 72.5 + 90.5) / 3,
  });
  near(delta('e/p/aligned'), {
    value: (80 + 90 + 100) / 3 - (64 + 81 + 100) / 3,
    at: 1000,
    baseline: (64 + 81 + 100) / 3,
  });
  assert.equal(delta('e/p/beyond'), null);
  // The baseline's recent mean is that of its last three values (64, 81, 100).
  near(delta('e/p/unmarked'), { value: 7 - 245 / 3, at: null, baseline: 245 / 3 });
  near(delta('e/p/apart'), { value: 9 - 245 / 3, at: null, baseline: 245 / 3 });
  assert.equal(delta('e/p/base'), null);
  // values keeps the recent mean over the window.
  assert.equal(arms.find((item) => item.id === 'e/p/offset').values['eval/return'], 100);
});

// Progress that goes back: a run resumed from an earlier checkpoint in the same W&B run, or one
// whose progress restarted at 0. The records from that step on replace the earlier ones at
// progress values at least the new one.
async function resumed(t, window, runs) {
  const { server, call } = await fixture(t);
  await call('project_lineage_settings_update', { id: 'e/p', metric: 'eval/return', window });
  // Each segment: [first update, last update, value(update)], or a record of progress alone.
  const rows = (segments) => {
    const out = [];
    for (const segment of segments)
      if (typeof segment === 'number') out.push({ _step: out.length, update: segment });
      else
        for (let update = segment[0]; update <= segment[1]; update += segment[3] ?? 100)
          out.push({ _step: out.length, update, 'eval/return': segment[2](update) });
    return out;
  };
  await run(server, 'base', { rows: rows(runs.base) });
  await call('study_save', { project: 'e/p', id: 's', baseline: 'e/p/base' });
  for (const [name, segments] of Object.entries(runs))
    if (name !== 'base')
      await run(server, name, { config: { lineage: { study: 's' } }, rows: rows(segments) });
  const { arms } = await call('study_get', { project: 'e/p', id: 's' });
  return (id) => arms.find((item) => item.id === 'e/p/' + id).deltas['eval/return'];
}
const close = (actual, expected) => {
  assert.ok(actual, 'a matched delta');
  for (const key of Object.keys(expected))
    assert.ok(
      Math.abs(actual[key] - expected[key]) < 1e-9,
      `${key}: ${actual[key]} ≠ ${expected[key]}`,
    );
};

test('matched progress follows a baseline resumed from an earlier checkpoint', async (t) => {
  // The baseline ran to 1500, then resumed from 1000 and ran to 2000 with other values; the
  // arm ends at 1300, so it meets only the resumed segment (u / 100 + 50).
  const delta = await resumed(t, 3, {
    base: [
      [0, 1500, (u) => u / 100],
      [1000, 2000, (u) => u / 100 + 50],
    ],
    arm: [[0, 1300, () => 0]],
    // Its last three points cross the resume: 900 from the first segment, 950 between 900 (9)
    // and 1000 (60), and 1000 from the resumed one.
    across: [[0, 1000, () => 1, 50]],
  });
  close(delta('arm'), { value: -62, at: 1300, baseline: 62 });
  close(delta('across'), { value: 1 - 103.5 / 3, at: 1000, baseline: 103.5 / 3 });
});

test('matched progress follows a baseline whose progress restarted at 0', async (t) => {
  // The restart logs its progress alone first, so its first metric point is at 100: every
  // earlier point is replaced, including the one at 0, and the arm's point at 50 lies outside.
  const delta = await resumed(t, 4, {
    base: [[0, 1000, (u) => u / 100], 0, [100, 1000, (u) => u / 100 + 100]],
    arm: [[0, 200, () => 0, 50]],
  });
  close(delta('arm'), { value: -101.5, at: 200, baseline: 101.5 });
});

test('matched progress takes a resumed arm’s last points after the resume', async (t) => {
  // The arm ran to 1000, then resumed from 600 and ran to 900: its last five points are 500
  // from the first segment and 600 to 900 from the resumed one.
  const delta = await resumed(t, 5, {
    base: [[0, 2000, (u) => u / 100]],
    arm: [
      [0, 1000, () => 100],
      [600, 900, () => 200],
    ],
  });
  close(delta('arm'), { value: (100 + 4 * 200) / 5 - 7, at: 900, baseline: 7 });
});

test('matched progress finds a resume in sealed history blocks', async (t) => {
  const { server, call } = await fixture(t);
  await call('project_lineage_settings_update', { id: 'e/p', metric: 'eval/return', window: 5 });
  // Three thousand updates, then a resume from 1000 for three thousand more.
  const rows = Array.from({ length: 6000 }, (_, i) => {
    const update = i < 3000 ? i : i - 2000;
    return { _step: i, update, 'eval/return': i < 3000 ? update : update + 10000 };
  });
  await run(server, 'base', { rows });
  await call('study_save', { project: 'e/p', id: 's', baseline: 'e/p/base' });
  await run(server, 'arm', {
    config: { lineage: { study: 's' } },
    rows: Array.from({ length: 1501 }, (_, i) => ({ _step: i, update: i, 'eval/return': i + 5 })),
  });
  while (await server.db.call('storageMaintain', 60000));
  const { arms } = await call('study_get', { project: 'e/p', id: 's' });
  close(arms.find((item) => item.id === 'e/p/arm').deltas['eval/return'], {
    value: 5 - 10000,
    at: 1500,
    baseline: 1500 - 2 + 10000,
  });
});

test('matched progress reads sealed history blocks', async (t) => {
  const { directory, server, call } = await fixture(t);
  await call('project_lineage_settings_update', { id: 'e/p', metric: 'eval/return', window: 5 });
  // Several thousand points, logged on different grids with progress in its own records too.
  const history = (count, every, offset, value) =>
    Array.from({ length: count }, (_, i) => ({
      _step: i,
      update: offset + i * every,
      ...(i % 3 === 0 ? {} : { 'eval/return': value(offset + i * every) }),
    }));
  await run(server, 'base', { rows: history(5000, 2, 0, (u) => u / 2) });
  await call('study_save', { project: 'e/p', id: 's', baseline: 'e/p/base' });
  await run(server, 'arm', {
    config: { lineage: { study: 's' } },
    rows: history(6000, 3, 1, (u) => u / 2 + 10),
  });
  // Seal every finished run's tail, as the server's maintenance does between requests.
  while (await server.db.call('storageMaintain', 60000));
  const raw = new Database(join(directory, 'randl.sqlite3'), { readonly: true }),
    sealed = raw
      .prepare(
        "SELECT k.id,count(*) n FROM point_blocks b JOIN run_keys k ON k.key=b.run WHERE k.id IN ('e/p/base','e/p/arm') GROUP BY k.id ORDER BY k.id",
      )
      .all();
  raw.close();
  assert.deepEqual(
    sealed.map((row) => [row.id, row.n > 2]),
    [
      ['e/p/arm', true],
      ['e/p/base', true],
    ],
  );
  const { arms } = await call('study_get', { project: 'e/p', id: 's' });
  const delta = arms.find((item) => item.id === 'e/p/arm').deltas['eval/return'];
  // The baseline's last value is at update 9998; the arm's last five points within it are
  // its updates up to 9997, where the baseline's line is u / 2.
  assert.ok(Math.abs(delta.value - 10) < 1e-9, String(delta.value));
  assert.equal(delta.at, 9997);
});

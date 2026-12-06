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
  // ideas, and a plan promoted from an idea.
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.exec(`
    DROP TABLE claims; DROP TABLE claim_versions;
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
  // Findings became claims: topics kept as legacy topics, authors as created_by.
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
      ['width', 'established', '', 'Model/width', 'curator', 'current'],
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
});

test('an idea whose id another study holds stops the move instead of being lost', async (t) => {
  const { directory, server, call } = await fixture(t);
  await call('study_save', { project: 'e/p', id: 'dup', title: 'A study made since' });
  await server.app.close();
  const raw = new Database(join(directory, 'randl.sqlite3'));
  raw.exec(
    'CREATE TABLE ideas(project TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,id))',
  );
  const idea = raw.prepare('INSERT INTO ideas VALUES(?,?,?,?,?,?)');
  idea.run('e/p', 'dup', JSON.stringify({ title: 'An idea', status: 'open' }), 1, 1, '');
  idea.run('e/p', 'other', JSON.stringify({ title: 'Other', status: 'open' }), 1, 1, '');
  raw.close();
  await assert.rejects(createServer(directory), /e\/p dup already name other studies/);
  // Nothing moved: both ideas are still there, and no study was added.
  const check = new Database(join(directory, 'randl.sqlite3'), { readonly: true });
  t.after(() => check.close());
  assert.deepEqual(check.prepare('SELECT id FROM ideas ORDER BY id').pluck().all(), [
    'dup',
    'other',
  ]);
  assert.deepEqual(check.prepare('SELECT id FROM studies').pluck().all(), ['dup']);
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
  // Recent means over the lineage window (2) and their differences from the baseline.
  assert.deepEqual(arm('e/p/base').values, { 'eval/return': 2.5 });
  assert.deepEqual(arm('e/p/by-lineage').values, { 'eval/return': 5 });
  assert.deepEqual(arm('e/p/by-lineage').deltas, { 'eval/return': 2.5 });
  assert.deepEqual(arm('e/p/by-plan').deltas, { 'eval/return': null });
  // The checkpoint folder is an ignored key, so only the rate counts as a change.
  assert.deepEqual(arm('e/p/by-lineage').changes, { count: 1, keys: ['rl.lr'] });
  assert.deepEqual(arm('e/p/by-plan').changes, { count: 0, keys: [] });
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

test('study saves are versioned, refuse stale versions and need an outcome to conclude', async (t) => {
  const { server, call } = await fixture(t);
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
  const audited = (await server.db.call('auditList')).map((entry) => entry.tool);
  assert.deepEqual(
    audited.filter((tool) => tool.startsWith('study_')),
    ['study_save', 'study_delete', 'study_save', 'study_save', 'study_save'],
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
  await cli('studies', 'delete', '--project', 'e/p', '--id', 's1');
  assert.deepEqual((await cli('studies', 'list', '--project', 'e/p')).studies, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from '../backend/dist/server.js';
import { occupancy, placeholderLength } from '../backend/dist/occupancy.js';
import { Store } from '../backend/dist/database.js';
import { lineageDefaults } from '../backend/dist/lineage.js';

// GPU occupancy for the Plans page, with synthetic hosts, runs and plans.
const hour = 3600,
  now = 100 * hour;
const segment = (host, slot, gpus, from = 0, to = null, model = 'GPU 24GB') => ({
  from_update: from,
  to_update: to,
  host,
  gpu_count: gpus?.length ?? 2,
  gpu_ids: gpus,
  gpu_model: model,
  slot,
});
const run = (id, fields) => ({
  id,
  name: id,
  state: 'finished',
  verdict: null,
  start: 0,
  end: 0,
  compute: null,
  progress: null,
  budget: null,
  from: null,
  plan: null,
  audit: null,
  ...fields,
});
const plan = (id, fields) => ({
  id,
  name: id,
  queue: null,
  after: null,
  created: 0,
  since: 0,
  request: { gpus: 1, ...fields.request },
  ...fields,
});
// The GPUs a host has, in the inventory.
const gpus = (host, ids, memory = 24, allowed = true) =>
  ids.map((gpu) => ({ host, gpu, model: 'GPU', memory_gb: memory, allowed }));

test('finished, running and planned bars sit on the GPUs they use', () => {
  const runs = [
    // Two finished runs on slot a (GPUs 1 and 2): 1000 updates in 10 hours each.
    run('old1', {
      start: 70 * hour,
      end: 80 * hour,
      progress: 1000,
      budget: 1000,
      from: 0,
      verdict: 'rejected',
      compute: { host: 'alpha', gpu_count: 2, segments: [segment('alpha', 'a', [1, 2])] },
    }),
    run('old2', {
      start: 80 * hour,
      end: 90 * hour,
      progress: 1000,
      budget: 1000,
      from: 0,
      compute: { host: 'alpha', gpu_count: 2, segments: [segment('alpha', 'a', [1, 2])] },
    }),
    // Running on slot a since hour 95: 500 of 1000 updates done, so 5 more hours.
    run('live', {
      state: 'running',
      start: 95 * hour,
      progress: 500,
      budget: 1000,
      from: 0,
      audit: 0.4,
      compute: { host: 'alpha', gpu_count: 2, segments: [segment('alpha', 'a', [1, 2])] },
    }),
    // A running run with no compute block cannot be placed.
    run('lost', { state: 'running', start: 99 * hour }),
  ];
  const plans = [
    plan('next', { request: { gpus: 2, hosts: ['alpha'] }, queue: 1, updates: 200 }),
    plan('then', { request: { gpus: 2 }, queue: 2 }),
    plan('wide', { request: { gpus: 3 }, queue: 3, updates: 100 }),
  ];
  const result = occupancy(runs, plans, now, gpus('alpha', [0, 1, 2]));
  assert.deepEqual(
    result.hosts.map((host) => [host.host, host.model, host.rows.map((row) => row.gpu)]),
    [['alpha', 'GPU 24GB', [0, 1, 2]]],
  );
  assert.deepEqual(result.unplaced, [{ id: 'lost', name: 'lost' }]);
  const bar = (id) => result.bars.find((item) => item.id === id);
  assert.deepEqual(bar('old1#0').rows, ['alpha/1', 'alpha/2']);
  assert.equal(bar('old1#0').verdict, 'rejected');
  assert.equal(bar('live#0').kind, 'running');
  assert.equal(bar('live#0').end, now);
  const remaining = bar('live#0:remaining');
  assert.equal(remaining.kind, 'remaining');
  assert.ok(remaining.estimated);
  assert.equal(remaining.end, now + 5 * hour);
  assert.equal(remaining.rate, 36);
  // Two GPUs come free when the running run ends; next takes them and runs 200 updates at
  // the 36 s per update two GPUs on alpha have run at, after the run it follows.
  assert.deepEqual(bar('plan:next').gpus, [0, 1]);
  assert.equal(bar('plan:next').start, now + 5 * hour);
  assert.equal(bar('plan:next').end, now + 5 * hour + 200 * 36);
  assert.deepEqual(bar('plan:next').follows, ['live']);
  // No stated length: as long as two-GPU runs here usually go (1000 updates).
  assert.equal(bar('plan:then').start, bar('plan:next').end);
  assert.equal(bar('plan:then').end - bar('plan:then').start, 1000 * 36);
  assert.equal(bar('plan:then').unknownLength, false);
  assert.deepEqual(bar('plan:then').follows, ['plan:next']);
  // Three GPUs only once all of alpha is free.
  assert.equal(bar('plan:wide').start, bar('plan:then').end);
  assert.deepEqual(bar('plan:wide').rows, ['alpha/0', 'alpha/1', 'alpha/2']);
  assert.deepEqual(result.unfit, []);
});

test("a plan's estimated hours set its length; running runs keep their measured end", () => {
  const compute = (gpus) => ({
    host: 'alpha',
    gpu_count: gpus.length,
    segments: [segment('alpha', 'a', gpus)],
  });
  const runs = [
    // Measured: 500 of 1000 updates in 5 hours, so 5 more, whatever its plan estimated.
    run('measured', {
      state: 'running',
      start: 95 * hour,
      progress: 500,
      budget: 1000,
      from: 0,
      compute: compute([0]),
      estimate: { seconds: 2 * hour, from: 95 * hour },
    }),
    // No budget to measure against: its plan's 8 hours from when the plan started.
    run('estimated', {
      state: 'running',
      start: 90 * hour,
      progress: 100,
      compute: compute([1]),
      estimate: { seconds: 8 * hour, from: 96 * hour },
    }),
  ];
  const plans = [
    // Stated updates would take 200 × 36 s; the estimate wins.
    plan('stated', { request: { gpus: 1 }, queue: 1, updates: 200, estimated_hours: 3 }),
    plan('inferred', { request: { gpus: 1 }, queue: 2, updates: 100 }),
  ];
  const result = occupancy(runs, plans, now, gpus('alpha', [0, 1]));
  const bar = (id) => result.bars.find((item) => item.id === id);
  assert.equal(bar('measured#0:remaining').end, now + 5 * hour);
  assert.equal(bar('measured#0:remaining').basis, 'progress');
  assert.equal(bar('estimated#0:remaining').end, 104 * hour);
  assert.equal(bar('estimated#0:remaining').basis, 'estimate');
  assert.equal(bar('plan:stated').end - bar('plan:stated').start, 3 * hour);
  assert.equal(bar('plan:stated').basis, 'estimate');
  // 100 updates at the median pace of alpha's single-GPU runs: 36 and 360 s per update.
  assert.equal(bar('plan:inferred').end - bar('plan:inferred').start, 100 * 198);
  assert.equal(bar('plan:inferred').basis, 'pace');
});

test('a run paused and resumed draws apart, leaving its GPUs to the run between', () => {
  const on56 = { host: 'alpha', gpu_count: 2, segments: [segment('alpha', 'a', [5, 6], 0)] };
  const runs = [
    // Logged 80-82 h, paused, then resumed 88-92 h: the same run ID.
    run('paused', {
      start: 80 * hour,
      end: 92 * hour,
      progress: 600,
      from: 0,
      compute: on56,
      active: [
        [80 * hour, 82 * hour],
        [88 * hour, 92 * hour],
      ],
    }),
    // Ran on the same GPUs during the pause.
    run('between', { start: 82 * hour, end: 88 * hour, progress: 100, from: 0, compute: on56 }),
    // Paused, then running again since 97 h.
    run('again', {
      state: 'running',
      start: 93 * hour,
      progress: 300,
      budget: 600,
      from: 0,
      compute: { host: 'alpha', gpu_count: 1, segments: [segment('alpha', 'b', [1], 0)] },
      active: [
        [93 * hour, 94 * hour],
        [97 * hour, 99 * hour],
      ],
    }),
  ];
  const result = occupancy(runs, [], now);
  const of = (id) => result.bars.filter((bar) => bar.run === id);
  assert.deepEqual(
    of('paused').map((bar) => [bar.id, bar.start / hour, bar.end / hour, bar.kind]),
    [
      ['paused#0.0', 80, 82, 'past'],
      ['paused#0', 88, 92, 'past'],
    ],
  );
  // Nothing shares GPUs 5 and 6 with the run between, so it needs no lane.
  assert.equal(of('between')[0].lanes ?? 1, 1);
  // 300 updates in the 4 h it logged (1 h, then 97 h to now at 100 h), not the 7 h since it began.
  const running = of('again').find((bar) => bar.kind === 'running');
  assert.deepEqual([running.start / hour, running.end / hour], [97, 100]);
  assert.equal(running.rate, (4 * hour) / 300);
  assert.equal(of('again').find((bar) => bar.kind === 'remaining').end, now + 300 * running.rate);
});

test('plans queued after a run wait for its end, after a plan for its start; unknown lengths are placeholders', () => {
  const runs = [
    run('live', {
      state: 'running',
      start: 98 * hour,
      progress: 100,
      budget: 400,
      from: 0,
      compute: { host: 'beta', gpu_count: 1, segments: [segment('beta', 's0', [0])] },
    }),
  ];
  const plans = [
    // Queued after a plan listed later, which is queued after the running run.
    plan('second', { request: { gpus: 1, hosts: ['gamma'] }, after: 'plan:first', queue: 1 }),
    plan('first', { request: { gpus: 1, hosts: ['gamma'] }, after: 'live', queue: 2 }),
  ];
  const result = occupancy(runs, plans, now, [...gpus('beta', [0]), ...gpus('gamma', [3, 4])]);
  const bar = (id) => result.bars.find((item) => item.id === id);
  const liveEnd = now + 300 * ((2 * hour) / 100);
  assert.equal(bar('live#0:remaining').end, liveEnd);
  assert.equal(bar('plan:first').start, liveEnd);
  // Nothing has run on gamma, so its length is a placeholder.
  assert.ok(bar('plan:first').unknownLength);
  assert.equal(bar('plan:first').basis, 'placeholder');
  assert.equal(bar('plan:first').end, liveEnd + placeholderLength);
  // Queued after a plan: it may start once that plan starts, as the allocator decides; gamma
  // has a second GPU for it.
  assert.equal(bar('plan:second').start, bar('plan:first').start);
  assert.notDeepEqual(bar('plan:second').gpus, bar('plan:first').gpus);
  assert.deepEqual(
    result.hosts.map((host) => [host.host, host.rows.length]),
    [
      ['beta', 1],
      // Its two GPUs in the inventory, not indices 0 to 4.
      ['gamma', 2],
    ],
  );
});

test('a running run without a compute block sits on the GPUs its plan was allocated, or still holds back its queue', () => {
  const runs = [
    // Carries a plan allocated GPUs 3 and 4 on h: placed on them.
    run('placed', {
      state: 'running',
      start: 98 * hour,
      progress: 200,
      budget: 1200,
      from: 0,
      placement: { host: 'h', gpus: [3, 4] },
    }),
    // No compute and no plan: unplaced, but it ends in 2 h (100 of 200 updates in 2 h).
    run('loose', { state: 'running', start: 98 * hour, progress: 100, budget: 200, from: 0 }),
  ];
  const result = occupancy(
    runs,
    [plan('behind', { request: { gpus: 1, hosts: ['k'] }, after: 'loose' })],
    now,
    gpus('k', [0]),
  );
  const bar = (id) => result.bars.find((item) => item.id === id);
  assert.deepEqual(bar('placed#0').rows, ['h/3', 'h/4']);
  assert.ok(bar('placed#0').inferred);
  assert.equal(bar('placed#0:remaining').end, now + 1000 * 36);
  assert.deepEqual(result.unplaced, [{ id: 'loose', name: 'loose' }]);
  assert.equal(bar('plan:behind').start, now + 2 * hour);
});

test('segments without GPU indices share one row per host in lanes; moves between hosts split a run', () => {
  const runs = [
    run('a', {
      start: 10 * hour,
      end: 20 * hour,
      compute: { host: 'h', gpu_count: 2, segments: [segment('h', null, null)] },
    }),
    run('b', {
      start: 15 * hour,
      end: 25 * hour,
      compute: { host: 'h', gpu_count: 2, segments: [segment('h', null, null)] },
    }),
    run('c', {
      start: 21 * hour,
      end: 30 * hour,
      compute: { host: 'h', gpu_count: 2, segments: [segment('h', null, null)] },
    }),
    // Moved from h to k at update 500 (reached at hour 44, from history), back at 800
    // (interpolated: 80% of the way from hour 40 to 50); a launch that did nothing is dropped.
    run('moved', {
      start: 40 * hour,
      end: 50 * hour,
      progress: 1000,
      from: 0,
      reached: { 500: 44 * hour },
      compute: {
        host: 'h',
        gpu_count: 1,
        segments: [
          segment('h', 's', [0], 0, 0),
          segment('h', 's', [0], 0, 500),
          segment('k', 't', [1], 500, 800),
          segment('h', 's', [0], 800, null),
        ],
      },
    }),
  ];
  const result = occupancy(runs, [], now);
  const placed = (id) => {
    const bar = result.bars.find((item) => item.id === id);
    return [bar.rows, bar.lane, bar.lanes];
  };
  // a and b overlap, so they split the row; c starts after a ends and reuses its lane.
  assert.deepEqual(placed('a#0'), [['h/?'], 0, 2]);
  assert.deepEqual(placed('b#0'), [['h/?'], 1, 2]);
  assert.deepEqual(placed('c#0'), [['h/?'], 0, 2]);
  const moved = result.bars.filter((bar) => bar.run === 'moved');
  assert.deepEqual(
    moved.map((bar) => [bar.host, bar.start / hour, bar.end / hour]),
    [
      ['h', 40, 44],
      ['k', 44, 48],
      ['h', 48, 50],
    ],
  );
  assert.deepEqual(
    result.hosts.map((host) => host.rows.map((row) => row.key)),
    [
      ['h/0', 'h/?'],
      ['k/0', 'k/1'],
    ],
  );
  // The moved run overlaps nothing, so it keeps whole rows.
  assert.deepEqual(
    moved.map((bar) => bar.lanes),
    [1, 1, 1],
  );
});

test('runs sharing GPUs at the same time stack in lanes, one lane across all their GPUs', () => {
  const on = (gpus) => ({ host: 'g', gpu_count: gpus.length, segments: [segment('g', 's', gpus)] });
  const runs = [
    run('train', { start: 10 * hour, end: 20 * hour, compute: on([0, 1]) }),
    // An audit on GPU 1 while training runs, and one on GPUs 0-1 while both do.
    run('audit', { start: 12 * hour, end: 18 * hour, compute: on([1]) }),
    run('probe', { start: 13 * hour, end: 14 * hour, compute: on([0, 1]) }),
    // The next run on the same GPUs, after the first ends.
    run('next', { start: 20 * hour, end: 30 * hour, compute: on([0, 1]) }),
  ];
  const result = occupancy(runs, [], now);
  const lane = (id) => {
    const bar = result.bars.find((item) => item.run === id);
    return [bar.lane, bar.lanes];
  };
  assert.deepEqual(['train', 'audit', 'probe', 'next'].map(lane), [
    [0, 3],
    [1, 3],
    [2, 3],
    // After the others end it overlaps nothing, so it takes whole rows again.
    [0, 1],
  ]);
  // A run nobody overlaps keeps whole rows, even after a hand-over of a few minutes.
  const alone = occupancy(
    [
      run('a', { start: 0, end: 10 * hour, compute: on([0]) }),
      run('b', { start: 10 * hour - 300, end: 20 * hour, compute: on([0]) }),
    ],
    [],
    now,
  );
  assert.deepEqual(
    alone.bars.map((bar) => [bar.lane, bar.lanes]),
    [
      [0, 1],
      [0, 1],
    ],
  );
});

test('project_occupancy reads compute blocks, settings, history times and open plans', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-occupancy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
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
  const compute = (segments) => ({ host: segments.at(-1).host, gpu_count: 2, segments });
  // Still running: it moved from h to k at update 50.
  await server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name: 'moved',
    displayName: 'v1',
    config: {
      lineage: {
        value: {
          verdict: 'adopted',
          compute: compute([segment('h', 's', [0, 1], 0, 50), segment('k', 't', [2, 3], 50)]),
        },
      },
      train: { value: { budget: 1000, start: 0 } },
    },
  });
  // Updates 0..100 logged since the run started; update 50 is reached 50 ms in.
  const { started } = await server.db.call('run', 'e/p/moved');
  await server.db.call('ingest', 'e/p/moved', {
    files: {
      'wandb-history.jsonl': {
        offset: 0,
        content: Array.from({ length: 11 }, (_, i) =>
          JSON.stringify({ _step: i, _timestamp: started + i / 100, update: i * 10 }),
        ),
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await server.db.call('upsert', {
    entity: 'e',
    project: 'p',
    name: 'carried',
    displayName: 'v2',
    state: 'finished',
    config: { lineage: { value: { plan: 'p-done' } } },
  });
  await call('gpus_save', { project: 'e/p', host: 'k', gpus: [2, 3], memory_gb: 24 });
  const onK = { gpus: 2, hosts: ['k'] };
  await call('plan_save', { project: 'e/p', id: 'p-open', name: 'v3', resources: onK });
  await call('plan_save', { project: 'e/p', id: 'p-done', name: 'v2-plan', resources: onK });
  await call('plan_save', { project: 'e/p', id: 'p-off', resources: onK, status: 'cancelled' });
  // Fields a plan never had stay out of its record, so saving it again changes nothing.
  assert.equal(
    (await call('plan_save', { project: 'e/p', id: 'p-open', name: 'v3' })).status,
    'unchanged',
  );
  // Its updates come from its config file: budget 140 less start 100.
  assert.equal(
    (
      await call('plan_save', {
        project: 'e/p',
        id: 'p-open',
        config_yaml: 'train:\n  budget: 140\n  start: 100\n',
      })
    ).status,
    'updated',
  );
  await call('project_lineage_settings_update', {
    id: 'e/p',
    budgetKey: 'train.budget',
    startKey: 'train.start',
  });
  const result = await call('project_occupancy', { project: 'e/p' });
  const moved = result.bars.filter((bar) => bar.run === 'e/p/moved');
  assert.deepEqual(
    moved.map((bar) => [bar.kind, bar.host, bar.rows, bar.verdict]),
    [
      ['past', 'h', ['h/0', 'h/1'], 'adopted'],
      ['running', 'k', ['k/2', 'k/3'], 'adopted'],
      ['remaining', 'k', ['k/2', 'k/3'], 'adopted'],
    ],
  );
  assert.ok(Math.abs(moved[1].start - (started + 0.05)) < 1e-6);
  // 100 of 1000 updates done.
  assert.equal(moved[2].progress, 100);
  assert.equal(moved[2].budget, 1000);
  // Only the open plan is queued; the carried-out and cancelled ones are not.
  const planned = result.bars.filter((bar) => bar.kind === 'planned');
  assert.deepEqual(
    planned.map((bar) => [bar.plan, bar.gpus, bar.budget]),
    [['p-open', [2, 3], 40]],
  );
  assert.deepEqual(result.unplaced, []);
  // The tool is not offered to the Assistant: it carries plan records.
  const { tools } = await import('../backend/dist/tools.js').then((module) => ({
    tools: module.toolCatalog,
  }));
  assert.equal(tools.find((tool) => tool.name === 'project_occupancy').agent, false);
});

test("a pause in a run's history (over 30 minutes without a record) splits its bar", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-occupancy-pause-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(directory);
  t.after(() => store.close?.());
  const t0 = Date.now() / 1000 - 6 * hour;
  store.upsert({
    entity: 'e',
    project: 'p',
    name: 'paused',
    config: {
      lineage: {
        value: { compute: { host: 'k', gpu_count: 2, segments: [segment('k', 't', [2, 3], 0)] } },
      },
    },
  });
  // Logged for 20 minutes, silent for 2 hours, then 10 more: a 23-minute silence would not split.
  store.ingest('e/p/paused', {
    files: {
      'wandb-history.jsonl': {
        offset: 0,
        content: [0, 600, 1200, 8400, 9000].map((offset, step) =>
          JSON.stringify({ _step: step, _timestamp: t0 + offset, update: step * 10 }),
        ),
      },
    },
    complete: true,
  });
  store.db
    .prepare('UPDATE runs SET created=?, started=?, finished=? WHERE id=?')
    .run(t0, t0, t0 + 9000, 'e/p/paused');
  const job = store.occupancy('e/p', lineageDefaults);
  let step = job.next();
  while (!step.done) step = job.next();
  assert.deepEqual(
    step.value.bars
      .filter((bar) => bar.run === 'e/p/paused')
      .map((bar) => [bar.start - t0, bar.end - t0]),
    [
      [0, 1200],
      [8400, 9000],
    ],
  );
});

test('the timeline hides GPUs not for plans unless a run occupies them in the time in view', async () => {
  const { readFile } = await import('node:fs/promises');
  const ts = (await import('typescript')).default;
  const source = (
    await readFile(new URL('../frontend/src/plugins/occupancy.ts', import.meta.url), 'utf8')
  ).replace(/^import .*$/gm, '');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { visibleHosts } = await import(
    'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
  );
  const now = 1_000_000,
    day = 86400;
  const rows = (host, gpus) => gpus.map((gpu) => ({ key: host + '/' + gpu, gpu }));
  const bar = (host, gpu, kind, end) => ({
    kind,
    start: end - day / 2,
    end,
    rows: [host + '/' + gpu],
  });
  const data = {
    now,
    hosts: [
      // gpu-a: GPUs 2 and 3 kept for others; an audit runs on GPU 2.
      { host: 'gpu-a', rows: rows('gpu-a', [0, 1, 2, 3]), reserved: [2, 3] },
      // gpu-b: every GPU kept for others, one ran there a day ago; its row of runs that
      // logged no GPUs is hidden with them while it is empty.
      {
        host: 'gpu-b',
        rows: [...rows('gpu-b', [0, 1]), { key: 'gpu-b/?', gpu: null }],
        reserved: [0, 1],
      },
      { host: 'gpu-c', rows: rows('gpu-c', [0, 1]), reserved: [0, 1] },
    ],
    bars: [
      bar('gpu-a', 2, 'running', now),
      bar('gpu-b', 0, 'past', now - day),
      bar('gpu-c', 0, 'past', now - 7 * day),
    ],
  };
  // In view: the last two days and the next day.
  const shown = visibleHosts(data, false, [now - 2 * day, now + day]);
  assert.deepEqual(
    shown.hosts.map((host) => [host.host, host.rows.map((row) => row.key)]),
    [
      ['gpu-a', ['gpu-a/0', 'gpu-a/1', 'gpu-a/2']],
      ['gpu-b', ['gpu-b/0']],
    ],
  );
  assert.equal(shown.hidden, 4);
  const all = visibleHosts(data, true, [now - 2 * day, now + day]);
  assert.deepEqual([all.hosts.length, all.hidden], [3, 0]);
  // Scrolled back a week: the run on gpu-c comes into view, the recent ones leave it.
  assert.deepEqual(
    visibleHosts(data, false, [now - 8 * day, now - 6 * day]).hosts.map((host) => [
      host.host,
      host.rows.map((row) => row.key),
    ]),
    [
      ['gpu-a', ['gpu-a/0', 'gpu-a/1']],
      ['gpu-c', ['gpu-c/0']],
    ],
  );
});

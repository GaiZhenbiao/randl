import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createServer } from '../backend/dist/server.js';
import { Ledger } from '../backend/dist/ledger.js';
import { availability, unavailableSpans } from '../backend/dist/gpu-availability.js';
import { occupancy } from '../backend/dist/occupancy.js';

// When each inventory GPU was allowed, reserved or not listed: recorded by triggers on the
// inventory, seeded once from the audit log, and read by the GPU timeline.
const project = 'e/p';
const changes = (db, host = 'gpu-a') =>
  availability(db, project)
    .filter((change) => change.host === host)
    .map(({ gpu, allowed }) => [gpu, allowed]);
/** Waits for the clock to move on, so successive changes get their own times. */
const tick = () => {
  const start = Date.now();
  while (Date.now() < start + 2);
};
const ledger = () => {
  const db = new Database(':memory:');
  // Project deletion also clears the project's areas setting (database.ts owns the table).
  db.exec('CREATE TABLE server_settings(key TEXT PRIMARY KEY,value TEXT)');
  return { db, ledger: new Ledger(db) };
};

test('saving GPUs records only changes between allowed, reserved and not listed', () => {
  const { db, ledger: store } = ledger();
  store.gpusSave({ project, host: 'gpu-a', gpus: [0, 1], model: 'L4', by: 'me' });
  assert.deepEqual(changes(db), [
    [0, true],
    [1, true],
  ]);
  // A note, a model, a repeat and a dry run change no GPU's availability.
  store.gpusSave({ project, host: 'gpu-a', gpus: [0, 1], note: 'shared', model: 'L40' });
  store.gpusSave({ project, host: 'gpu-a', gpus: [0, 1], note: 'shared', model: 'L40' });
  store.gpusSave({ project, host: 'gpu-a', gpus: [1], allowed: false, dryRun: true });
  assert.equal(changes(db).length, 2);
  tick();
  store.gpusSave({ project, host: 'gpu-a', gpus: [1], allowed: false, by: 'me' });
  tick();
  // Replace removes GPU 0; GPU 2 is new.
  store.gpusSave({ project, host: 'gpu-a', gpus: [1, 2], replace: true });
  tick();
  store.gpusDelete({ project, host: 'gpu-a', gpus: [1] });
  assert.deepEqual(changes(db), [
    [0, true],
    [0, null],
    [1, true],
    [1, false],
    [1, null],
    [2, true],
  ]);
  // The latest change of each GPU matches the inventory.
  const latest = new Map(availability(db, project).map((change) => [change.gpu, change.allowed]));
  for (const gpu of store.gpus(project)) assert.equal(latest.get(gpu.gpu), gpu.allowed);
  // A whole host's deletion, then the project's, which removes its history too.
  tick();
  store.gpusDelete({ project, host: 'gpu-a' });
  assert.deepEqual(changes(db).at(-1), [2, null]);
  store.deleteProject(project);
  assert.deepEqual(availability(db, project), []);
});

test('spans: a GPU is unavailable from its reservation until it is allowed or removed', () => {
  const at = (since, gpu, allowed) => ({ host: 'h', gpu, since, allowed });
  const history = [
    at(1, 0, true),
    at(2, 0, false),
    at(5, 0, true),
    at(7, 0, false),
    at(3, 1, false),
    at(4, 1, null),
    at(6, 1, false),
    at(8, 1, false),
    at(1, 2, true),
    { host: 'other', gpu: 0, since: 1, allowed: false },
  ].sort((a, b) => a.gpu - b.gpu || a.since - b.since);
  assert.deepEqual(unavailableSpans(history, 'h'), [
    { gpu: 0, from: 2, to: 5 },
    { gpu: 0, from: 7, to: null },
    { gpu: 1, from: 3, to: 4 },
    { gpu: 1, from: 6, to: null },
  ]);
  // The timeline's hosts carry them; a host never reserved carries none.
  const timeline = occupancy(
    [],
    [],
    10,
    [
      { host: 'h', gpu: 0, model: 'L4', memory_gb: 24, allowed: false },
      { host: 'free', gpu: 0, model: 'L4', memory_gb: 24, allowed: true },
    ],
    history,
  );
  const byHost = Object.fromEntries(timeline.hosts.map((host) => [host.host, host]));
  assert.deepEqual(byHost.h.unavailable, unavailableSpans(history, 'h'));
  assert.equal(byHost.free.unavailable, undefined);
});

test('a database from before the history is seeded once from the audit log', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE audit(id INTEGER PRIMARY KEY,time REAL,tool TEXT,arguments TEXT)');
  db.exec(
    "CREATE TABLE gpu_inventory(project TEXT NOT NULL,host TEXT NOT NULL,gpu INTEGER NOT NULL,model TEXT NOT NULL DEFAULT '',memory_gb REAL,allowed INTEGER NOT NULL DEFAULT 1,note TEXT NOT NULL DEFAULT '',updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,host,gpu))",
  );
  const audit = db.prepare('INSERT INTO audit(id,time,tool,arguments) VALUES(?,?,?,?)');
  // The log was pruned: it starts at id 100, after GPU 2 was saved without `allowed`.
  [
    [100, 10, 'gpus_save', { project, host: 'old', gpus: [0, 1], allowed: true }],
    [101, 20, 'gpus_save', { project, host: 'old', gpus: [1, 2], model: 'L4' }],
    [102, 30, 'host_save', { host: 'old', rename_to: 'gpu-a' }],
    [103, 40, 'gpus_save', { project, host: 'old', gpus: [1], allowed: false }],
    [104, 50, 'gpus_delete', { project, host: 'gpu-a', gpus: [0] }],
    [105, 60, 'gpus_save', { project, host: 'gpu-a', gpus: [1], allowed: true, dryRun: true }],
    [106, 70, 'gpus_save', { project: 'x/y', host: 'gpu-z', gpus: [0], allowed: false }],
    [107, 80, 'project_delete', { id: 'x/y' }],
    [108, 90, 'gpus_save', { project, host: 'gpu-b', gpus: [0], allowed: false }],
  ].forEach(([id, time, tool, args]) => audit.run(id, time, tool, JSON.stringify(args)));
  const inventory = db.prepare(
    'INSERT INTO gpu_inventory(project,host,gpu,allowed,updated,by) VALUES(?,?,?,?,?,?)',
  );
  // GPU 2 has been reserved since before the log; gpu-b's GPU went without a log entry.
  inventory.run(project, 'gpu-a', 1, 0, 40, 'me');
  inventory.run(project, 'gpu-a', 2, 0, 5, 'me');
  new Ledger(db);
  const history = () =>
    availability(db, project).map(({ host, gpu, since, allowed }) => [host, gpu, since, allowed]);
  const seeded = history();
  assert.deepEqual(
    seeded.filter(([host]) => host === 'gpu-a'),
    [
      ['gpu-a', 0, 10, true],
      ['gpu-a', 0, 50, null],
      ['gpu-a', 1, 10, true],
      ['gpu-a', 1, 40, false],
      // Unknown until the inventory's own time for it.
      ['gpu-a', 2, 5, false],
    ],
  );
  // The log's last word on gpu-b is reserved; the inventory lacks it, so it is gone from now.
  assert.deepEqual(
    seeded.filter(([host]) => host === 'gpu-b').map(([, gpu, , allowed]) => [gpu, allowed]),
    [
      [0, false],
      [0, null],
    ],
  );
  assert.deepEqual(availability(db, 'x/y'), []);
  // A second start records nothing new; the triggers carry on from the seed.
  new Ledger(db);
  assert.deepEqual(history(), seeded);
  db.prepare("UPDATE gpu_inventory SET allowed=1,updated=100 WHERE host='gpu-a' AND gpu=2").run();
  assert.deepEqual(
    availability(db, project)
      .filter((change) => change.gpu === 2)
      .at(-1),
    { host: 'gpu-a', gpu: 2, since: 100, allowed: true },
  );
});

test('a host renamed or deleted through the tools keeps its history', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-gpu-availability-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = await createServer(directory);
  t.after(() => server.app.close());
  await server.db.call('upsert', { entity: 'e', project: 'p', name: 'seed', state: 'finished' });
  const call = (name, payload) => server.tools.execute(name, payload);
  await call('gpus_save', { project, host: 'old-a', gpus: [0, 1], by: 'me' });
  tick();
  await call('gpus_save', { project, host: 'old-a', gpus: [1], allowed: false, by: 'me' });
  await call('host_save', { host: 'old-a', rename_to: 'gpu-a', by: 'me' });
  tick();
  // The old name is an alias that gpus_save accepts.
  await call('gpus_save', { project, host: 'old-a', gpus: [1], allowed: true, by: 'me' });
  const db = new Database(join(directory, 'randl.sqlite3'), { readonly: true });
  t.after(() => db.close());
  assert.deepEqual(changes(db, 'old-a'), []);
  assert.deepEqual(changes(db), [
    [0, true],
    [1, true],
    [1, false],
    [1, true],
  ]);
  const { hosts } = await call('project_occupancy', { project });
  assert.deepEqual(
    hosts.find((host) => host.host === 'gpu-a')?.unavailable?.map((span) => span.gpu),
    [1],
  );
  await call('host_delete', { host: 'gpu-a', by: 'me' });
  const latest = new Map(changes(db));
  assert.deepEqual(
    [...latest],
    [
      [0, null],
      [1, null],
    ],
  );
});

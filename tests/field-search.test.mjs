import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../frontend/src/field-search.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { fieldRows, fieldAt, pinnedFieldRows } = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
);

const config = {
  _wandb: { value: { cli_version: '0.19' } },
  seed: { value: 7, desc: null },
  rl: {
    value: {
      algorithm: { learning_rate: 3e-4, actor_step_kl: { limit: null } },
      environment: { total_envs: 4096 },
    },
  },
  data: { value: { entities: { count: [3, 5] } } },
};
const names = (rows) => rows.map((row) => row.name);

test('without a query the rows are the unwrapped top-level fields', () => {
  const rows = fieldRows(config, '', { wrapped: true });
  assert.deepEqual(names(rows), ['seed', 'rl', 'data']);
  assert.equal(rows[0].value, 7);
  assert.deepEqual(rows[1].value, config.rl.value);
  assert.deepEqual(names(fieldRows(config, '  ', { wrapped: true, system: true })), [
    '_wandb',
    'seed',
    'rl',
    'data',
  ]);
});

test('a nested key is found by any part of its dotted path, ignoring case', () => {
  for (const query of [
    'learning',
    'LEARNING_RATE',
    'algorithm.learning',
    'rl.algorithm.learning_rate',
  ])
    assert.deepEqual(
      fieldRows(config, query, { wrapped: true }).map(({ name, value }) => [name, value]),
      [['rl.algorithm.learning_rate', 3e-4]],
      query,
    );
  assert.deepEqual(names(fieldRows(config, 'total_envs', { wrapped: true })), [
    'rl.environment.total_envs',
  ]);
  assert.deepEqual(fieldRows(config, 'nothing_here', { wrapped: true }), []);
});

test('the shallowest matching branch is shown whole', () => {
  const rows = fieldRows(config, 'algorithm', { wrapped: true });
  assert.deepEqual(names(rows), ['rl.algorithm']);
  assert.deepEqual(rows[0].value, config.rl.value.algorithm);
  assert.deepEqual(names(fieldRows(config, 'rl', { wrapped: true })), ['rl']);
  assert.deepEqual(names(fieldRows(config, 'kl', { wrapped: true })), [
    'rl.algorithm.actor_step_kl',
  ]);
});

test('arrays and media values are leaves, and system fields stay hidden unless asked', () => {
  assert.deepEqual(names(fieldRows(config, 'count', { wrapped: true })), ['data.entities.count']);
  assert.deepEqual(fieldRows(config, '0', { wrapped: true }), []);
  assert.deepEqual(fieldRows(config, 'cli_version', { wrapped: true }), []);
  assert.deepEqual(names(fieldRows(config, 'cli_version', { wrapped: true, system: true })), [
    '_wandb.cli_version',
  ]);
  const summary = { video: { _type: 'video-file', path: 'media/a.mp4' }, audit: { success: 0.5 } };
  assert.deepEqual(fieldRows(summary, 'path'), []);
  assert.deepEqual(names(fieldRows(summary, 'success')), ['audit.success']);
});

test('summary values are not unwrapped unless the layout is wrapped', () => {
  const summary = { score: { value: 1 } };
  assert.deepEqual(fieldRows(summary, '')[0].value, { value: 1 });
  assert.deepEqual(names(fieldRows(summary, 'value')), ['score.value']);
});

test('fieldAt reads a dotted path, including keys that contain dots', () => {
  assert.deepEqual(fieldAt(config, 'rl.algorithm.learning_rate', { wrapped: true }), {
    found: true,
    value: 3e-4,
  });
  assert.deepEqual(fieldAt(config, 'seed', { wrapped: true }), { found: true, value: 7 });
  assert.deepEqual(fieldAt(config, 'rl.algorithm.actor_step_kl.limit', { wrapped: true }), {
    found: true,
    value: null,
  });
  assert.equal(fieldAt(config, 'rl.algorithm.missing', { wrapped: true }).found, false);
  assert.equal(fieldAt(config, 'data.entities.count.0', { wrapped: true }).found, false);
  const dotted = { 'a.b': { c: 1 }, a: { b: 2 } };
  assert.deepEqual(fieldAt(dotted, 'a.b.c'), { found: true, value: 1 });
  assert.deepEqual(fieldAt(dotted, 'a.b'), { found: true, value: { c: 1 } });
});

test('pinned paths come first in pin order, missing ones marked, and a query narrows both', () => {
  const pins = ['rl.environment.total_envs', 'rl.algorithm.learning_rate', 'eval.seed'];
  const rows = pinnedFieldRows(config, '', pins, { wrapped: true });
  assert.deepEqual(
    rows.map(({ name, pinned, missing }) => [name, pinned, missing]),
    [
      ['rl.environment.total_envs', true, false],
      ['rl.algorithm.learning_rate', true, false],
      ['eval.seed', true, true],
      ['seed', false, false],
      ['rl', false, false],
      ['data', false, false],
    ],
  );
  assert.equal(rows[0].value, 4096);
  assert.equal(rows[2].value, undefined);
  assert.deepEqual(names(pinnedFieldRows(config, 'learning', pins, { wrapped: true })), [
    'rl.algorithm.learning_rate',
  ]);
  // A pinned top-level field is not listed twice.
  assert.deepEqual(names(pinnedFieldRows(config, '', ['seed'], { wrapped: true })), [
    'seed',
    'rl',
    'data',
  ]);
});

test('a dotted top-level key that spells a nested path is listed once', () => {
  const fields = { 'a.b': 1, a: { b: 2 } };
  assert.deepEqual(
    fieldRows(fields, 'b').map(({ name, value }) => [name, value]),
    [['a.b', 1]],
  );
});

test('pinned system fields follow the system toggle', () => {
  const pins = ['_wandb.cli_version', 'seed'];
  assert.deepEqual(names(pinnedFieldRows(config, '', pins, { wrapped: true })), [
    'seed',
    'rl',
    'data',
  ]);
  assert.deepEqual(names(pinnedFieldRows(config, '', pins, { wrapped: true, system: true })), [
    '_wandb.cli_version',
    'seed',
    '_wandb',
    'rl',
    'data',
  ]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../frontend/src/field-tree.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { fieldTree, fieldAt, fieldRows, sectionPaths, childrenOf, kindOf, leafText, copyText } =
  await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const config = {
  _wandb: { value: { cli_version: '0.19' } },
  seed: { value: 7, desc: null },
  rl: {
    value: {
      algorithm: { learning_rate: 3e-4, actor_step_kl: { limit: null } },
      environment: { total_envs: 4096 },
    },
  },
  data: { value: { entities: { count: [3, 5] }, stages: [{ gate: 0.5 }, { gate: 0.7 }] } },
};
const roots = (options = {}) => fieldTree(config, { wrapped: true, ...options });
const closed = () => false;
const labels = (rows) => rows.map((row) => row.label);
const paths = (rows) => rows.map((row) => row.node.path);

test('top-level fields are unwrapped and system fields hidden unless asked', () => {
  assert.deepEqual(
    roots().map(({ path, kind }) => [path, kind]),
    [
      ['seed', 'leaf'],
      ['rl', 'section'],
      ['data', 'section'],
    ],
  );
  assert.equal(roots()[0].value, 7);
  assert.deepEqual(
    roots({ system: true }).map((node) => node.path),
    ['_wandb', 'seed', 'rl', 'data'],
  );
});

test('sections hold objects and arrays of objects; arrays of scalars are values', () => {
  assert.equal(kindOf({ a: 1 }), 'section');
  assert.equal(kindOf([{ a: 1 }]), 'section');
  assert.equal(kindOf([1, 2]), 'leaf');
  assert.equal(kindOf({}), 'leaf');
  assert.equal(kindOf(null), 'leaf');
  const stages = fieldAt(roots(), 'data.stages');
  assert.deepEqual(
    childrenOf(stages).map(({ path, name, key }) => [path, name, key]),
    [
      ['data.stages.0', '0', '[0]'],
      ['data.stages.1', '1', '[1]'],
    ],
  );
});

test('fieldAt reads dotted paths, array indexes and keys that contain dots', () => {
  assert.equal(fieldAt(roots(), 'rl.algorithm.learning_rate').value, 3e-4);
  assert.equal(fieldAt(roots(), 'rl.algorithm.actor_step_kl.limit').value, null);
  assert.equal(fieldAt(roots(), 'data.stages.1.gate').value, 0.7);
  assert.equal(fieldAt(roots(), 'rl.algorithm.missing'), null);
  assert.equal(fieldAt(roots(), 'data.entities.count.0'), null);
  const dotted = fieldTree({ 'a.b': { c: 1 }, a: { b: 2 } });
  assert.equal(fieldAt(dotted, 'a.b.c').value, 1);
  assert.deepEqual(fieldAt(dotted, 'a.b').value, { c: 1 });
});

test('without a query the tree shows top-level fields and the open sections under them', () => {
  assert.deepEqual(labels(fieldRows(roots(), { open: closed }).fields), ['seed', 'rl', 'data']);
  const open = new Set(['rl', 'rl.algorithm', 'data', 'data.stages']);
  const rows = fieldRows(roots(), { open: (group, path) => open.has(path) }).fields;
  assert.deepEqual(
    rows.map((row) => [row.label, row.depth, row.open]),
    [
      ['seed', 0, false],
      ['rl', 0, true],
      ['algorithm', 1, true],
      ['learning_rate', 2, false],
      ['actor_step_kl', 2, false],
      ['environment', 1, false],
      ['data', 0, true],
      ['entities', 1, false],
      ['stages', 1, true],
      ['[0]', 2, false],
      ['[1]', 2, false],
    ],
  );
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
});

test('a query lists each shallowest matching field by its path, with the match marked', () => {
  for (const query of ['learning', 'LEARNING_RATE', 'algorithm.learning'])
    assert.deepEqual(
      labels(fieldRows(roots(), { query, open: closed }).fields),
      ['rl.algorithm.learning_rate'],
      query,
    );
  const [row] = fieldRows(roots(), { query: 'Learning', open: closed }).fields;
  assert.deepEqual(row.match, [13, 21]);
  assert.equal(row.depth, 0);
  assert.deepEqual(labels(fieldRows(roots(), { query: 'algorithm', open: closed }).fields), [
    'rl.algorithm',
  ]);
  assert.deepEqual(labels(fieldRows(roots(), { query: 'gate', open: closed }).fields), [
    'data.stages.0.gate',
    'data.stages.1.gate',
  ]);
  // A matching section opens in place, its fields named by their own keys.
  const opened = fieldRows(roots(), {
    query: 'algorithm',
    open: (group, path) => path === 'rl.algorithm',
  }).fields;
  assert.deepEqual(labels(opened), ['rl.algorithm', 'learning_rate', 'actor_step_kl']);
  assert.equal(opened[1].match, null);
  assert.deepEqual(fieldRows(roots(), { query: 'nothing_here', open: closed }).fields, []);
  assert.deepEqual(fieldRows(roots(), { query: 'cli_version', open: closed }).fields, []);
});

test('a dotted top-level key that spells a nested path is listed once', () => {
  const rows = fieldRows(fieldTree({ 'a.b': 1, a: { b: 2 } }), { query: 'b', open: closed });
  assert.deepEqual(
    rows.fields.map((row) => [row.label, row.node.value]),
    [['a.b', 1]],
  );
});

test('pinned paths come first in pin order, open on their own, and missing ones are marked', () => {
  const pins = ['rl.environment.total_envs', 'rl.algorithm', 'eval.seed', 'data.stages.1'];
  const open = (group, path) => group === 'pinned' && path === 'rl.algorithm';
  const { pinned, fields } = fieldRows(roots(), { pins, open });
  assert.deepEqual(
    pinned.map((row) => [row.label, row.depth, row.missing]),
    [
      ['rl.environment.total_envs', 0, false],
      ['rl.algorithm', 0, false],
      ['learning_rate', 1, false],
      ['actor_step_kl', 1, false],
      ['eval.seed', 0, true],
      ['data.stages.1', 0, false],
    ],
  );
  assert.equal(pinned[0].node.value, 4096);
  assert.ok(pinned.every((row) => row.id.startsWith('pinned:')));
  // The tree below is unchanged and keeps its own open state.
  assert.deepEqual(labels(fields), ['seed', 'rl', 'data']);
  assert.deepEqual(
    labels(fieldRows(roots(), { pins, query: 'learning', open: closed }).pinned),
    [],
  );
  assert.deepEqual(labels(fieldRows(roots(), { pins, query: 'total', open: closed }).pinned), [
    'rl.environment.total_envs',
  ]);
});

test('pinned system fields follow the system toggle', () => {
  const pins = ['_wandb.cli_version', 'seed'];
  assert.deepEqual(labels(fieldRows(roots(), { pins, open: closed }).pinned), ['seed']);
  assert.deepEqual(
    labels(fieldRows(roots({ system: true }), { pins, system: true, open: closed }).pinned),
    ['_wandb.cli_version', 'seed'],
  );
});

test('sectionPaths lists every section, arrays of objects included', () => {
  assert.deepEqual(sectionPaths(roots()), [
    'rl',
    'rl.algorithm',
    'rl.algorithm.actor_step_kl',
    'rl.environment',
    'data',
    'data.entities',
    'data.stages',
    'data.stages.0',
    'data.stages.1',
  ]);
});

test('values read as logged and copy as text or indented JSON', () => {
  assert.equal(leafText(3e-7), '3e-7');
  assert.equal(leafText(4096), '4096');
  assert.equal(leafText([28, 8, 6]), '[28, 8, 6]');
  assert.equal(leafText(['a', null]), '["a", null]');
  assert.equal(leafText('cosine'), 'cosine');
  assert.equal(leafText({}), '{}');
  assert.equal(copyText(0.5), '0.5');
  assert.equal(copyText({ a: [1] }), '{\n  "a": [\n    1\n  ]\n}');
});

test('sibling fields share the width of their longest label, sections aside', () => {
  const open = new Set(['rl', 'rl.algorithm']);
  const rows = fieldRows(roots(), { open: (group, path) => open.has(path) }).fields;
  assert.deepEqual(
    rows.map((row) => [row.label, row.width]),
    [
      ['seed', 4],
      ['rl', 4],
      ['algorithm', 0],
      ['learning_rate', 13],
      ['actor_step_kl', 13],
      ['environment', 0],
      ['data', 4],
    ],
  );
  const closedRows = fieldRows(roots(), { open: closed }).fields;
  assert.deepEqual(
    closedRows.map((row) => row.width),
    [4, 4, 4],
  );
  // Search results and pinned rows align on their whole paths.
  assert.deepEqual(
    fieldRows(roots(), { query: 'gate', open: closed }).fields.map((row) => row.width),
    [18, 18],
  );
  const { pinned } = fieldRows(roots(), {
    pins: ['seed', 'rl.environment', 'rl.environment.total_envs'],
    open: closed,
  });
  assert.deepEqual(
    pinned.map((row) => row.width),
    [25, 25, 25],
  );
});

test('row ids stay unique when a pin sits inside another open pin or a dotted key repeats a path', () => {
  const open = () => true;
  const { pinned } = fieldRows(roots(), { pins: ['rl', 'rl.environment'], open });
  assert.equal(new Set(pinned.map((row) => row.id)).size, pinned.length);
  assert.equal(pinned.filter((row) => row.node.path === 'rl.environment').length, 2);
  const dotted = fieldRows(fieldTree({ 'x.y': 1, x: { y: 2 } }), { open }).fields;
  assert.deepEqual(
    dotted.map((row) => row.node.path),
    ['x.y', 'x', 'x.y'],
  );
  assert.equal(new Set(dotted.map((row) => row.id)).size, dotted.length);
});

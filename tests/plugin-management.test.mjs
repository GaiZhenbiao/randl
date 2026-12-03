import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { createServer } from '../backend/dist/server.js';
import { Plugins, builtins } from '../backend/dist/plugins.js';

test('built-in enable state persists through manager instances and server restarts without duplicate registry entries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-builtin-settings-'));
  let server;
  t.after(async () => {
    await server?.app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const restart = async () => {
    await server?.app.close();
    server = await createServer(directory);
  };
  const assertRegistry = async (manager, enabled) => {
    const plugins = await manager.list();
    assert.equal(plugins.length, new Set(plugins.map((plugin) => plugin.id)).size);
    assert.equal(plugins.filter((plugin) => plugin.id === 'line').length, 1);
    assert.equal(plugins.find((plugin) => plugin.id === 'line').builtin, true);
    assert.equal(plugins.find((plugin) => plugin.id === 'line').enabled, enabled);
    assert.equal(plugins.find((plugin) => plugin.id === 'area').enabled, true);
  };
  await restart();
  await assertRegistry(server.plugins, true);
  const disabled = await server.app.inject({
    method: 'POST',
    url: '/api/plugins/line/disable',
    payload: {},
  });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json().enabled, false);
  await assertRegistry(new Plugins(server.db, directory), false);
  assert.equal(
    (await server.tools.execute('plugins_list', {})).find((plugin) => plugin.id === 'line').enabled,
    false,
  );
  assert.ok(
    !(await server.db.call('plugins')).some((plugin) => plugin.id === 'line'),
    'Built-in overrides must not create duplicate external-plugin records',
  );
  assert.equal(
    builtins.find((plugin) => plugin.id === 'line').enabled,
    true,
    'A local override must not mutate global built-in defaults',
  );

  await restart();
  await assertRegistry(server.plugins, false);
  const view = await server.tools.execute('view_create', { name: 'Disabled plugin check' });
  await assert.rejects(
    server.tools.execute('panel_add', { view: view.id, plugin: 'line', metric: 'loss' }),
    /not enabled/i,
  );
  const enabled = await server.app.inject({
    method: 'POST',
    url: '/api/plugins/line/enable',
    payload: {},
  });
  assert.equal(enabled.statusCode, 200, enabled.body);
  const edited = await server.tools.execute('panel_add', {
    view: view.id,
    plugin: 'line',
    metric: 'loss',
  });
  assert.equal(edited.body.panels[0].plugin, 'line');
  await restart();
  await assertRegistry(server.plugins, true);
  const removed = await server.app.inject({
    method: 'POST',
    url: '/api/plugins/line/remove',
    payload: {},
  });
  assert.equal(removed.statusCode, 400, removed.body);
  assert.match(removed.json().error, /built.?in|bundled/i);
  await assertRegistry(server.plugins, true);
});

const modules = new Map();
async function frontendModule(relative) {
  if (modules.has(relative)) return modules.get(relative);
  const file = new URL('../frontend/src/' + relative + '.ts', import.meta.url);
  const source = await readFile(file, 'utf8');
  let code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies = [...code.matchAll(/from\s+(['"])(\.[^'"]+)\1/g)].map((match) => match[2]);
  for (const dependency of new Set(dependencies)) {
    let url;
    if(dependency.endsWith('.json')){
      const data=await readFile(new URL(dependency,file),'utf8');url='data:text/javascript;base64,'+Buffer.from('export default '+data).toString('base64');
    }else{
      const absolute=new URL(dependency+'.ts',file),root=new URL('../frontend/src/',import.meta.url);
      url=await frontendModule(absolute.pathname.slice(root.pathname.length,-3));
    }
    code = code
      .replaceAll("'" + dependency + "'", JSON.stringify(url))
      .replaceAll('"' + dependency + '"', JSON.stringify(url));
  }
  const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
  modules.set(relative, url);
  return url;
}

test('bar plot options include zero on linear scales and preserve explicit or logarithmic axes', async () => {
  const { barOptions } = await import(await frontendModule('plugins/bar'));
  let option;
  const update = (values, settings = {}) =>
    (option = barOptions({
      locale: 'en',
      translate: (key) => key,
      panel: { id: 'bar', plugin: 'bar', metric: 'score', metrics: ['score'], settings },
      dark: false,
      data: {
        snapshot: true,
        sampled: false,
        metrics: ['score'],
        series: values.map((value, index) => ({
          id: 'r' + index,
          name: 'Run ' + index,
          attributes: { score: value },
          values: { score: value === null ? [] : [[0, value]] },
        })),
      },
    }));
  for (const values of [
    [2, 4],
    [-2, -4],
    [-3, 5],
  ]) {
    update(values);
    assert.equal(option.yAxis.type, 'value');
    assert.equal(option.yAxis.scale, false, 'Linear bars must retain the default zero baseline');
    assert.equal(option.yAxis.min, undefined);
    assert.equal(option.yAxis.max, undefined);
    assert.deepEqual(
      option.series[0].data.map((point) => point.value),
      values,
    );
  }
  update([2, null], { yMin: 1, yMax: 5 });
  assert.equal(option.yAxis.min, 1);
  assert.equal(option.yAxis.max, 5);
  assert.equal(
    option.series[0].data[1].value,
    null,
    'A zero baseline must not turn missing values into zeros',
  );
  update([2, 4], { yScale: 'log' });
  assert.equal(option.yAxis.type, 'log');
  assert.equal(option.yAxis.scale, true);
});

test('the custom-panels skill example installs, enables and takes its option in a panel', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-skill-panel-'));
  const server = await createServer(directory);
  t.after(async () => {
    await server.app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const example = join(process.cwd(), '.claude/skills/randl-custom-panels/example');
  const installed = await server.plugins.install(example);
  assert.deepEqual(
    [installed.id, installed.enabled, installed.renderer, installed.settings.options.length],
    ['latest-bars', false, 'dom', 1],
  );
  await server.plugins.change(installed.id, 'enable');
  const view = await server.tools.execute('view_create', { name: 'Bars', project: 'e/p' });
  const added = await server.tools.execute('panel_add', {
    view: view.id,
    plugin: 'latest-bars',
    metric: 'loss',
    settings: { options: { 'latest-bars': { order: 'name' } } },
  });
  assert.equal(added.body.panels[0].settings.options['latest-bars'].order, 'name');
  await assert.rejects(
    server.tools.execute('panel_update', {
      view: view.id,
      id: added.body.panels[0].id,
      settings: { options: { 'latest-bars': { order: 'sideways' } } },
    }),
    (error) => error.code === 'PLUGIN_OPTION_INVALID',
  );
  const module = await server.app.inject(
    `/api/plugins/latest-bars/revisions/${installed.revision}/source/panel.js`,
  );
  assert.equal(module.statusCode, 200);
  assert.match(module.body, /export function create/);
});

test('extensions install like panels, declare what they extend, and are never panels', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'randl-extensions-'));
  const server = await createServer(directory);
  t.after(async () => {
    await server.app.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.ok(builtins.every((plugin) => plugin.kind === 'panel'));
  // The demo extension of the docs installs, starts disabled and lists what it declares.
  const demo = join(process.cwd(), 'examples/extensions/frame-marks');
  const installed = await server.plugins.install(demo);
  assert.deepEqual(
    [installed.kind, installed.enabled, installed.formats, installed.slots[0].edge],
    ['extension', false, [1], 'bottom'],
  );
  assert.deepEqual(installed.extends, [{ panels: ['image', 'video'], point: 'media.item' }, { panels: ['*'], point: 'panel' }]);
  await server.plugins.change(installed.id, 'enable');
  const listed = (await server.tools.execute('plugins_list', {})).find((p) => p.id === installed.id);
  assert.equal(listed.kind, 'extension');
  // A view stores its on/off choice, its slot placement and its options; bad values are refused.
  const view = await server.tools.execute('view_create', { name: 'Extensions', project: 'e/p' });
  await assert.rejects(
    server.tools.execute('panel_add', { view: view.id, plugin: installed.id, metric: 'clip' }),
    (error) => error.code === 'PLUGIN_NOT_PANEL',
  );
  const added = await server.tools.execute('panel_add', {
    view: view.id,
    plugin: 'video',
    metric: 'clip',
    settings: {
      extensions: { [installed.id]: true },
      extensionPlacement: { [installed.id + '/strip']: 'right' },
      options: { [installed.id]: { marker: 'ring' } },
    },
  });
  assert.deepEqual(added.body.panels[0].settings.extensionPlacement, {
    [installed.id + '/strip']: 'right',
  });
  for (const settings of [
    { options: { [installed.id]: { marker: 'square' } } },
    { extensionPlacement: { [installed.id + '/strip']: 'middle' } },
    { extensionPlacement: { [installed.id]: 'right' } },
    { extensions: { [installed.id]: 'yes' } },
  ]) {
    const refused = await server.app.inject({
      method: 'POST',
      url: '/api/tools/panel_update',
      payload: { view: view.id, id: added.body.panels[0].id, settings },
    });
    assert.equal(refused.statusCode, 400, JSON.stringify(settings));
  }
  // Manifests: an extension has targets and no panel fields; a panel has no extension fields.
  const source = async (name, fields) => {
    const folder = join(directory, 'sources', name);
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'panel.json'),
      JSON.stringify({ id: name, name, version: '1.0.0', apiVersion: 1, entry: 'panel.js', ...fields }),
    );
    await writeFile(join(folder, 'panel.js'), 'export function extend() {}\n');
    return folder;
  };
  const panel = await server.plugins.install(await source('own-points', { extensionPoints: ['row'] }));
  assert.deepEqual([panel.kind, panel.extensionPoints], ['panel', ['row']]);
  const target = { extends: [{ panels: ['own-points'], point: 'own-points.row' }] };
  assert.equal((await server.plugins.install(await source('row-marks', { kind: 'extension', ...target }))).kind, 'extension');
  for (const [name, fields, message] of [
    ['bad-kind', { kind: 'widget' }, /kind/],
    ['bad-target', { kind: 'extension', extends: [] }, /extends/],
    ['bad-point', { kind: 'extension', extends: [{ panels: ['video'], point: 'Item' }] }, /extends/],
    ['bad-panel-id', { kind: 'extension', extends: [{ panels: ['Video'], point: 'panel' }] }, /extends/],
    ['bad-formats', { kind: 'extension', ...target, formats: [0] }, /formats/],
    ['bad-slot', { kind: 'extension', ...target, slots: [{ name: 'a', edge: 'middle', size: 1 }] }, /slots/],
    [
      'repeated-slot',
      { kind: 'extension', ...target, slots: [{ name: 'a', edge: 'top', size: 1 }, { name: 'a', edge: 'left', size: 1 }] },
      /slots/,
    ],
    ['bad-data-kind', { kind: 'extension', ...target, dataKind: 'media' }, /dataKind/],
    ['panel-extends', { extends: target.extends }, /extends/],
    ['bad-points', { extensionPoints: ['a', 'a'] }, /extensionPoints/],
    [
      'slot-label',
      { kind: 'extension', ...target, slots: [{ name: 'a', edge: 'top', size: 1, label: 'slots.missing' }] },
      /locales\.en does not define/,
    ],
    [
      'extension-common',
      { kind: 'extension', ...target, settings: { common: ['legend'], options: [] } },
      /settings\.options only/,
    ],
  ])
    await assert.rejects(server.plugins.install(await source(name, fields)), message, name);
  // An update keeps the plugin's kind.
  const folder = await source('own-points', { kind: 'extension', ...target });
  await assert.rejects(server.plugins.install(folder, 'own-points'), /cannot turn a panel/);
  // A view never uses an extension as a panel's plugin.
  const saved = await server.tools.execute('view_get', { id: view.id });
  await assert.rejects(
    server.tools.execute('view_save', {
      id: view.id,
      version: saved.version,
      body: { ...saved.body, panels: [{ id: 'x', plugin: installed.id, metric: 'clip' }] },
    }),
    (error) => error.code === 'PLUGIN_NOT_PANEL',
  );
});

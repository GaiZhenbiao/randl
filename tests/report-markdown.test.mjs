import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import MarkdownIt from 'markdown-it';
import ts from 'typescript';
// Transpiles a frontend module to a data URL, replacing its relative imports.
async function load(name, imports = {}) {
  let js = ts.transpileModule(
    await readFile(new URL(`../frontend/src/${name}.ts`, import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  for (const [specifier, url] of Object.entries(imports))
    js = js.replaceAll(`'${specifier}'`, `'${url}'`);
  return 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
}
const { splitEmbeds, embeddedIds, linkify, buildRefIndex, runFileURL, markdownEnv } = await import(
  await load('report-markdown')
);
const plotSettings = await load('plot-settings', { './chart-math': await load('chart-math') });
const { defaultStudyPanels, defaultClaimPanels, uniquePanelId, reportPanelOf, storable } =
  await import(await load('report-panels', { './plot-settings': plotSettings }));

test('lines made only of panel embeds become rows; fenced code keeps them as text', () => {
  const source = [
    'Intro paragraph.',
    '',
    '::panel[loss]',
    'Between.',
    '  ::panel[a.1]   ::panel[b_2]  ',
    'Not alone ::panel[c]',
    '```md',
    '::panel[fenced]',
    '```',
    '~~~~',
    '::panel[tilde]',
    '~~~',
    '::panel[still-fenced]',
    '~~~~',
    '    ::panel[indented]',
    '::panel[-bad]',
    '::panel[end]',
  ].join('\n');
  const chunks = splitEmbeds(source);
  assert.deepEqual(
    chunks.map((chunk) => (chunk.kind === 'panels' ? chunk.ids : chunk.kind)),
    ['markdown', ['loss'], 'markdown', ['a.1', 'b_2'], 'markdown', ['end']],
  );
  assert.equal(chunks[0].text, 'Intro paragraph.\n');
  assert.match(chunks[4].text, /::panel\[fenced\]/);
  assert.match(chunks[4].text, /::panel\[still-fenced\]/);
  assert.match(chunks[4].text, /::panel\[indented\]/);
  assert.match(chunks[4].text, /::panel\[-bad\]/);
  assert.deepEqual([...embeddedIds(source)], ['loss', 'a.1', 'b_2', 'end']);
  assert.deepEqual(splitEmbeds(''), []);
  assert.deepEqual(splitEmbeds('::panel[x]\n\n::panel[y]'), [
    { kind: 'panels', ids: ['x'] },
    { kind: 'panels', ids: ['y'] },
  ]);
});

test('an ID repeated in one embed line shows once there, and again in another line', () => {
  assert.deepEqual(splitEmbeds('::panel[a] ::panel[b] ::panel[a]\n\n::panel[a] ::panel[a]'), [
    { kind: 'panels', ids: ['a', 'b'] },
    { kind: 'panels', ids: ['a'] },
  ]);
  assert.deepEqual([...embeddedIds('::panel[a] ::panel[a]')], ['a']);
});

test('reference-style links resolve across embed lines', () => {
  const md = new MarkdownIt({ html: false }),
    chunks = splitEmbeds(
      'See [the paper][p] and [later][q].\n::panel[a]\n[p]: https://example.com/p\n\n' +
        '[q]: https://example.com/q\n::panel[b]\n[p]: https://example.com/other',
    ),
    env = markdownEnv(md, chunks),
    html = chunks.map((chunk) => (chunk.kind === 'markdown' ? md.render(chunk.text, env) : ''));
  assert.match(html[0], /<a href="https:\/\/example.com\/p">the paper<\/a>/);
  assert.match(html[0], /<a href="https:\/\/example.com\/q">later<\/a>/);
  // Without the shared environment the first chunk has no definitions.
  assert.doesNotMatch(md.render(chunks[0].text), /<a /);
});

const runs = [
  { id: 'team/proj/abc123', display_name: 'v849_batch4x' },
  { id: 'team/proj/def456', display_name: 'v850_lr' },
  { id: 'team/proj/ghi789', display_name: 'v850_other' },
  { id: 'team/proj/jkl000', display_name: 'baseline' },
  { id: 'team/proj/dup1', display_name: 'twin' },
  { id: 'team/proj/dup2', display_name: 'twin' },
];
const refs = buildRefIndex(
  runs,
  ['lr-warmup-helps', 'single'],
  ['wide-heads-study'],
  (run) => '/team/proj/runs/' + run.id.split('/').at(-1),
);
function render(source) {
  const md = new MarkdownIt({ html: false, linkify: true });
  linkify(md, () => refs, { href: (kind, id) => `/${kind}/${id}` });
  return md.render(source);
}
const links = (html) =>
  [...html.matchAll(/<a href="([^"]*)"[^>]*data-ref-kind="(\w+)" data-ref-id="([^"]+)">(.*?)<\/a>/g)].map(
    (m) => [m[2], m[3], m[4]],
  );

test('runs link by full ID, short ID, display name and a unique v### prefix', () => {
  const html = render(
    'See team/proj/abc123, def456, baseline and v849. Not v850 (two runs), not twin, not v849_batch4xx or xv849.',
  );
  assert.deepEqual(links(html), [
    ['run', 'team/proj/abc123', 'team/proj/abc123'],
    ['run', 'team/proj/def456', 'def456'],
    ['run', 'team/proj/jkl000', 'baseline'],
    ['run', 'team/proj/abc123', 'v849'],
  ]);
  assert.match(html, /href="\/team\/proj\/runs\/abc123"/);
  // The full stop after v849 stays outside the link.
  assert.match(html, /v849<\/a>\. Not/);
});

test('claim and study IDs link in code spans, and in text only with a hyphen', () => {
  const html = render(
    'Per lr-warmup-helps, `single` and `wide-heads-study`; plain single and `lr-warmup` stay.',
  );
  assert.deepEqual(links(html), [
    ['claim', 'lr-warmup-helps', 'lr-warmup-helps'],
    ['claim', 'single', '<code>single</code>'],
    ['study', 'wide-heads-study', '<code>wide-heads-study</code>'],
  ]);
  assert.match(html, /href="\/claim\/lr-warmup-helps"/);
  assert.match(html, /href="\/study\/wide-heads-study"/);
});

test('text in links, fenced code and code blocks is never linked', () => {
  const html = render(
    [
      '[about baseline](https://example.com) and https://example.com/baseline',
      '',
      '```',
      'baseline v849',
      '```',
      '',
      '    baseline indented',
      '',
      '`baseline` **baseline**',
    ].join('\n'),
  );
  assert.deepEqual(links(html), [
    ['run', 'team/proj/jkl000', '<code>baseline</code>'],
    ['run', 'team/proj/jkl000', 'baseline'],
  ]);
  assert.match(html, /<pre><code>baseline v849\n<\/code><\/pre>/);
});

test('run-file images point at the run file preview route', () => {
  const html = render(
    '![chart](run-file:abc123/media/images/a%20b.jpg) ![full](run-file:team/proj/def456/x/y.png) ![unknown](run-file:zzz/y.png)',
  );
  assert.match(
    html,
    /src="\/api\/run-file-preview\?run=team%2Fproj%2Fabc123&amp;path=media%2Fimages%2Fa%20b\.jpg"/,
  );
  assert.match(html, /src="\/api\/run-file-preview\?run=team%2Fproj%2Fdef456&amp;path=x%2Fy\.png"/);
  assert.match(html, /src="run-file:zzz\/y.png"/);
  // A space in the source path, normalized by markdown-it, decodes once.
  assert.equal(
    runFileURL('run-file:other/team/run/p q.jpg', refs),
    '/api/run-file-preview?run=other%2Fteam%2Frun&path=p%20q.jpg',
  );
  assert.equal(runFileURL('run-file:abc123/', refs), undefined);
  assert.equal(runFileURL('https://x/y.png', refs), undefined);
});

test('default report panels: one line chart per metric over the progress key', () => {
  const panels = defaultStudyPanels(['eval/success', 'loss', 'eval/success', ''], {
    progressKey: 'update',
  });
  assert.deepEqual(
    panels.map((panel) => [panel.id, panel.plugin, panel.metric, panel.settings]),
    [
      ['eval-success', 'line', 'eval/success', { xAxis: 'update', legendPosition: 'bottom' }],
      ['loss', 'line', 'loss', { xAxis: 'update', legendPosition: 'bottom' }],
    ],
  );
  assert.deepEqual(defaultClaimPanels('eval/success', null)[0].settings, {
    legendPosition: 'bottom',
  });
  assert.deepEqual(defaultClaimPanels('', null), []);
});

test('panel IDs are made unique by suffixing and always match the ID pattern', () => {
  assert.equal(uniquePanelId('loss', []), 'loss');
  assert.equal(uniquePanelId('loss', ['loss']), 'loss-2');
  assert.equal(uniquePanelId('loss-2', ['loss', 'loss-2']), 'loss-3');
  assert.equal(uniquePanelId('—', []), 'panel');
  assert.equal(uniquePanelId('a/b c', []), 'a-b-c');
  assert.match(uniquePanelId('x'.repeat(200), []), /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
});

test('a copied workspace panel folds in the settings it inherits', () => {
  const plugins = [
    { id: 'line', kind: 'panel', settings: { common: [], options: [] } },
    { id: 'bands', kind: 'extension', extends: [{ panels: ['line'], point: 'x' }], settings: { common: [], options: [] } },
    { id: 'scatter', kind: 'panel', settings: { common: [], options: [] } },
  ];
  const copied = reportPanelOf(
    {
      id: '3f0c',
      section: 'Metrics',
      plugin: 'line',
      metric: 'loss',
      title: 'Loss',
      settings: { yScale: 'linear', smoothingMethod: 'ema', smoothingValue: 0.5 },
    },
    [
      {
        scope: 'workspace',
        settings: {
          xAxis: 'update',
          yScale: 'log',
          maxRuns: 5,
          marks: [{ x: 1 }],
          options: { line: { a: 1 }, scatter: { b: 2 }, bands: { c: true } },
        },
      },
      { scope: 'section', settings: { smoothingMethod: 'gaussian', smoothingValue: 3, maxRuns: null } },
    ],
    plugins,
    ['Loss'],
    ['team/proj/a'],
  );
  assert.equal(copied.section, undefined);
  assert.equal(copied.id, 'Loss-2');
  assert.deepEqual(copied.runs, ['team/proj/a']);
  assert.deepEqual(copied.settings, {
    xAxis: 'update',
    yScale: 'linear',
    maxRuns: null,
    options: { line: { a: 1 }, bands: { c: true } },
    smoothingMethod: 'ema',
    smoothingValue: 0.5,
  });
  assert.deepEqual(storable({ id: 'a', plugin: 'line', metric: 'm', settings: { marks: [], xAxis: 'u' } }).settings, {
    xAxis: 'u',
  });
});

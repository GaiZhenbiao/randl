import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { launchBrowser } from './helpers.mjs';

// Exercises the actual Panel.svelte and registry. Only the chart HTTP response
// and external plugin modules are fixtures; no running randl server is needed.
// PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome node tests/plugin-browser.mjs
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = await mkdtemp(join(tmpdir(), 'randl-plugin-browser-'));
let server;
let browser;
let passed = 0;
const fixture = (body) => `
  export async function create({ element, onCursor }) {
    const mode = ${JSON.stringify(body.mode)};
    window.pluginCalls.push('create:' + mode);
    window.pluginEmitters[element.closest('[data-panel-id]').dataset.panelId] = onCursor;
    element.dataset.fixture = mode;
    ${body.create || ''}
    return {
      update() { window.pluginCalls.push('update:' + mode); ${body.update || "element.textContent = mode + '-ready';"} },
      resize() { window.pluginCalls.push('resize:' + mode); ${body.resize || ''} },
      destroy() { window.pluginCalls.push('destroy:' + mode); ${body.destroy || 'element.replaceChildren();'} },
      ${body.cursor ? `showCursor(cursor) { window.pluginCalls.push('cursor:' + mode); ${body.cursor} }` : ''}
    };
  }
`;
const modules = new Map([
  ['healthy', fixture({ mode: 'healthy' })],
  [
    'shared-pairs',
    `export function create({element,echarts}) {
    const chart=echarts.init(element);
    window.sharedChart=chart;
    return {
      update({data}) {
        const points=data.series[0].values.loss;
        window.sharedPoints=points;
        chart.setOption({animation:false,xAxis:{type:'value'},yAxis:{type:'value'},
          dataZoom:[{type:'inside',filterMode:'filter'}],
          series:[0,1].map(i=>({type:'line',name:'s'+i,data:points,stack:'a',stackStrategy:'all',showSymbol:true,emphasis:{focus:'series'}}))},true);
        for(const point of points)Object.freeze(point);
        Object.freeze(points);
        window.sharedCanvas=element.querySelector('canvas');
      },
      resize(){chart.resize();},
      destroy(){chart.dispose();}
    };
  }`,
  ],
  [
    'create-failure',
    fixture({
      mode: 'create-failure',
      create: "element.textContent = 'partial create'; throw Error('create fixture failure');",
    }),
  ],
  [
    'update-failure',
    fixture({ mode: 'update-failure', update: "throw Error('update fixture failure');" }),
  ],
  [
    'resize-failure',
    fixture({ mode: 'resize-failure', resize: "throw Error('resize fixture failure');" }),
  ],
  [
    'destroy-failure',
    fixture({ mode: 'destroy-failure', destroy: "throw Error('destroy fixture failure');" }),
  ],
  [
    'cursor-failure',
    fixture({
      mode: 'cursor-failure',
      cursor: "if (cursor) throw Error('cursor fixture failure');",
    }),
  ],
  [
    'delayed-create',
    fixture({
      mode: 'delayed-create',
      create: 'await new Promise(resolve => window.releaseCreate = resolve);',
    }),
  ],
  [
    'delayed-create-failure',
    fixture({
      mode: 'delayed-create-failure',
      create:
        'await new Promise((_resolve, reject) => window.rejectCreate = () => reject(Error("late create fixture failure")));',
    }),
  ],
  [
    'delayed-update-failure',
    fixture({
      mode: 'delayed-update-failure',
      update:
        'return new Promise((_resolve, reject) => window.rejectUpdate = () => reject(Error("late update fixture failure")));',
    }),
  ],
  // The example panel of the randl-custom-panels agent skill, as an author would install it.
  [
    'latest-bars',
    await readFile(
      join(repository, '.claude/skills/randl-custom-panels/example/panel.js'),
      'utf8',
    ),
  ],
  // A custom panel with an extension point of its own: one site per row, laid out by the host
  // with the slots of the extensions on there (docs/reference/panel-extensions.md).
  [
    'row-panel',
    `export function create({ element, extensions }) {
      const sites = [];
      return {
        update() {
          if (sites.length) return;
          element.style.cssText += ';display:flex;flex-direction:column;gap:4px';
          for (const name of ['row-1', 'row-2']) {
            const container = document.createElement('div'), content = document.createElement('div');
            container.className = 'row';
            container.style.cssText = 'position:relative;height:80px';
            content.className = 'row-content';
            content.textContent = name;
            // The first row shows a picture, with a position and a background of its own.
            if (name === 'row-1') {
              const image = document.createElement('img');
              image.style.objectPosition = 'left top';
              content.style.background = 'rgb(1, 2, 3)';
              content.append(image);
            }
            container.append(content);
            element.append(container);
            sites.push(extensions.mount('row-panel.row', { container, content, item: { run: name } }));
          }
          window.rowAspect = extensions.aspect('row-panel.row', 2);
        },
        resize() {},
        destroy() { for (const site of sites) site.destroy(); element.replaceChildren(); },
      };
    }`,
  ],
  // An extension of that point, and of every panel's plot area.
  [
    'row-marks',
    `export function extend({ point, element, slots, picture }) {
      const slot = slots.side;
      let latest;
      picture.textContent = 'picture:' + point;
      // The test asks every instance to draw the picture in place of the media's, or not.
      (window.rowPictures ||= new Set()).add((replacePicture) => latest?.layout({ replacePicture }));
      // And to fail in the update that follows its request to draw the picture.
      let failing = false;
      (window.rowFailures ||= new Set()).add(() => {
        failing = true;
        latest?.layout({ replacePicture: true });
      });
      return {
        update(context) {
          latest = context;
          if (failing) {
            window.rowFailed = (window.rowFailed || 0) + 1;
            throw Error('row marks failed');
          }
          element.dataset.replaced = String(context.geometry.pictureReplaced);
          element.textContent = point === 'panel'
            ? 'panel:' + context.chart.series.length + ':' + context.options.tone
            : 'mark:' + context.item.run;
          if (slot) slot.textContent = 'slot:' + (context.item?.run || 'panel');
          const { theme } = context;
          element.dataset.theme = [theme.dark, /^(#|rgb)/.test(theme.color.text), theme.font.sans.includes('IBM Plex'), theme.type.label.size].join(':');
        },
        resize() {},
        destroy() { element.replaceChildren(); },
      };
    }`,
  ],
  [
    'invalid-lifecycle',
    'export function create({element}) { element.textContent="partial renderer"; return { update() {} }; }',
  ],
]);

try {
  await symlink(join(repository, 'node_modules'), join(directory, 'node_modules'));
  await writeFile(
    join(directory, 'index.html'),
    '<!doctype html><html><head><title>Plugin lifecycle fixture</title></head><body><div id="app"></div><script type="module" src="/entry.js"></script></body></html>',
  );
  await writeFile(
    join(directory, 'entry.js'),
    `import { mount } from 'svelte'; import Harness from './Harness.svelte'; mount(Harness, {target: document.querySelector('#app')});`,
  );
  await writeFile(
    join(directory, 'Harness.svelte'),
    `
    <script>
      import Panel from ${JSON.stringify(join(repository, 'frontend/src/Panel.svelte'))};
      import { installedPlugins } from ${JSON.stringify(join(repository, 'frontend/src/extensions/host.ts'))};
      let mode = $state('healthy');
      const info = id => ({id, kind:'panel', name:id, entry:'panel.js', revision:'fixture', builtin:false, enabled:true, renderer:id==='shared-pairs'?'echarts':'dom', settings:{common:[], options:[]}, ...(id==='row-panel'?{extensionPoints:['row']}:{})});
      installedPlugins.set([info('healthy'), info('row-panel'), {id:'row-marks', kind:'extension', name:'Row marks', version:'1.0.0', entry:'panel.js', revision:'fixture', builtin:false, enabled:true,
        extends:[{panels:['row-panel'], point:'row-panel.row'}, {panels:['healthy'], point:'panel'}], slots:[{name:'side', edge:'right', size:0.5}],
        settings:{common:[], options:[{key:'tone', tab:'display', type:'select', default:'plain', label:'tone', choices:[{value:'plain', label:'plain'}, {value:'bold', label:'bold'}]}]}}]);
      const marks = {extensions:{'row-marks':true}, options:{'row-marks':{tone:'bold'}}};
      const runs = [{id:'fixture/run',name:'fixture',display_name:'Fixture run',revision:1}];
      const noop = () => {};
      window.pluginCalls = [];
      window.pluginEmitters = {};
      window.pluginHarness = {setMode(next) { mode = next; }};
    </script>
    <main>
      <Panel panel={{id:'under-test',plugin:mode,metric:'loss',title:'Under test'}} plugin={info(mode)} {runs}
        dark={false} onedit={noop} onremove={noop} onduplicate={noop} onmove={noop}/>
      <Panel panel={{id:'unaffected',plugin:'healthy',metric:'loss',title:'Unaffected'}} plugin={info('healthy')} {runs}
        dark={false} onedit={noop} onremove={noop} onduplicate={noop} onmove={noop}/>
      <Panel panel={{id:'rows',plugin:'row-panel',metric:'loss',title:'Rows',settings:marks}} plugin={info('row-panel')} {runs}
        dark={false} onedit={noop} onremove={noop} onduplicate={noop} onmove={noop}/>
      <Panel panel={{id:'extended',plugin:'healthy',metric:'loss',title:'Extended',settings:marks}} plugin={info('healthy')} {runs}
        dark={false} onedit={noop} onremove={noop} onduplicate={noop} onmove={noop}/>
    </main>
    <style>
      :global(body) { margin: 0; }
      main { width: 800px; max-width: 90vw; }
      :global(.chart) { box-sizing:border-box; width:100%; position:relative; }
      :global(.plot) { height:220px; }
      :global(.chart-canvas) { width:100%; height:100%; }
    </style>
  `,
  );
  server = await createServer({
    configFile: false,
    root: directory,
    cacheDir: join(directory, 'vite-cache'),
    logLevel: 'error',
    plugins: [
      svelte(),
      {
        name: 'local-lifecycle-fixtures',
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            const requestPath = new URL(request.url || '/', 'http://localhost').pathname;
            const match = requestPath.match(
              /^\/api\/plugins\/([^/]+)\/revisions\/fixture\/source\/panel\.js$/,
            );
            if (match && modules.has(match[1])) {
              response.setHeader('Content-Type', 'application/javascript');
              response.end(modules.get(match[1]));
            } else if (requestPath === '/api/chart') {
              request.resume();
              response.setHeader('Content-Type', 'application/json');
              response.end(
                JSON.stringify({
                  sampled: false,
                  metrics: ['loss'],
                  series: [
                    {
                      id: 'fixture/run',
                      name: 'Fixture run',
                      values: {
                        loss: [
                          [0, 2],
                          [1, 1],
                        ],
                      },
                    },
                  ],
                }),
              );
            } else next();
          });
        },
      },
    ],
    server: { host: '127.0.0.1', port: 0, fs: { allow: [directory, repository] } },
  });
  await server.listen();
  const url = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchBrowser();

  async function check(name, callback) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.goto(url);
      const target = page.locator('[data-panel-id="under-test"]');
      const control = page.locator('[data-panel-id="unaffected"]');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect(control.locator('.chart-canvas')).toHaveText('healthy-ready');
      const mode = async (value) =>
        page.evaluate((next) => window.pluginHarness.setMode(next), value);
      const settled = async () => page.evaluate(() => new Promise(requestAnimationFrame));
      await callback({ page, target, control, mode, settled });
      await expect(control.locator('.chart-canvas')).toHaveText('healthy-ready');
      assert.deepEqual(errors, [], 'Lifecycle failures must not become unhandled browser errors');
      passed++;
      console.log('PASS ' + name);
    } catch (error) {
      console.error(
        JSON.stringify({
          check: name,
          status: await page.locator('.chart-status').allTextContents(),
          calls: await page.evaluate(() => window.pluginCalls),
          browserErrors: errors,
        }),
      );
      throw error;
    } finally {
      await page.close();
    }
  }

  await check(
    'external ECharts plugins share immutable pairs without changing stack or tooltip values',
    async ({ page, target, mode }) => {
      await mode('shared-pairs');
      await expect(target.locator('canvas')).toBeVisible();
      await expect.poll(() => page.evaluate(() => !!window.sharedPoints)).toBe(true);
      const result = await page.evaluate(() => {
        const chart = window.sharedChart,
          points = window.sharedPoints;
        const model = chart.getModel();
        const identity =
          model.getSeriesByIndex(0).option.data === points &&
          model._optionManager._optionBackup.baseOption.series[0].data === points;
        chart.dispatchAction({ type: 'highlight', seriesIndex: 0 });
        chart.dispatchAction({ type: 'dataZoom', startValue: 0, endValue: 1 });
        const series = chart.getModel().getSeriesByIndex(1),
          data = series.getData();
        const stack = data.get(data.getCalculationInfo('stackResultDimension'), data.count() - 1);
        chart.setOption({ series: [{ data: points }, { data: points }] });
        const tooltip = series.getDataParams(data.count() - 1).value;
        chart.setOption(
          {
            animation: false,
            xAxis: { type: 'value', min: 0, max: 2 },
            yAxis: { type: 'value', min: 0, max: 3 },
            series: [{ type: 'scatter', data: points }],
          },
          true,
        );
        chart.appendData({ seriesIndex: 0, data: [[2, 0.5]] });
        const appended = chart.getModel().getSeriesByIndex(0);
        const append = {
          count: appended.getRawData().count(),
          point: appended.getRawData().getRawDataItem(2),
          sourceLength: points.length,
          optionLength: appended.option.data.length,
        };
        const frozen = Object.freeze(points.map((point) => Object.freeze([...point])));
        chart.setOption({ series: [{ type: 'scatter', data: frozen }] });
        return {
          append,
          identity,
          stack,
          tooltip,
          png: chart.getDataURL().startsWith('data:image/png'),
          points,
        };
      });
      assert.deepEqual(result.append, {
        count: 3,
        point: [2, 0.5],
        sourceLength: 2,
        optionLength: 3,
      });
      assert.equal(result.identity, true);
      assert.equal(result.stack, 2);
      assert.deepEqual(result.tooltip, [1, 1]);
      assert.equal(result.png, true);
      assert.deepEqual(result.points, [
        [0, 2],
        [1, 1],
      ]);
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      assert.equal(
        await page.evaluate(() => window.sharedCanvas.width + window.sharedCanvas.height),
        0,
        'host releases installed-plugin canvas backing',
      );
    },
  );

  await check(
    'the custom-panels skill example renders through the real panel host',
    async ({ page, target, mode }) => {
      await mode('latest-bars');
      const row = target.locator('[data-run="fixture/run"]');
      await expect(row).toContainText('Fixture run');
      await expect(row).toContainText('1');
      await row.hover();
      await expect(row).toHaveCSS('opacity', '1');
      await page.mouse.move(1, 999);
      await expect(target.locator('.chart-status')).toHaveCount(0);
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
    },
  );
  for (const [id, message] of [
    ['create-failure', 'create fixture failure'],
    ['invalid-lifecycle', 'required rendering methods are missing'],
  ]) {
    await check(id + ' is contained and cleans partial DOM', async ({ target, mode }) => {
      await mode(id);
      await expect(target.locator('.chart-status')).toContainText(message);
      await expect(target.locator('.chart-canvas > *')).toHaveCount(0);
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect(target.locator('.chart-status')).toHaveCount(0);
    });
  }
  await check('update exception is local and replacement recovers', async ({ target, mode }) => {
    await mode('update-failure');
    await expect(target.locator('.chart-status')).toContainText('update fixture failure');
    await mode('healthy');
    await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
    await expect(target.locator('.chart-status')).toHaveCount(0);
  });
  await check('resize exception is caught through ResizeObserver', async ({ target, mode }) => {
    await mode('resize-failure');
    await expect(target.locator('.chart-canvas')).toHaveText('resize-failure-ready');
    await target.locator('.chart-canvas').evaluate((element) => (element.style.width = '75%'));
    await expect(target.locator('.chart-status')).toContainText('resize fixture failure');
  });
  await check(
    'throwing destroy removes its own DOM without breaking replacement',
    async ({ page, target, mode }) => {
      await mode('destroy-failure');
      await expect(target.locator('.chart-canvas')).toHaveText('destroy-failure-ready');
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect
        .poll(() => page.evaluate(() => window.pluginCalls.includes('destroy:destroy-failure')))
        .toBe(true);
      await expect(target.locator('.chart-canvas > *')).toHaveCount(1);
      await expect(target.locator('.chart-status')).toHaveCount(0);
    },
  );
  await check(
    'showCursor exception stays local when another panel publishes a cursor',
    async ({ page, target, mode }) => {
      await mode('cursor-failure');
      await expect(target.locator('.chart-canvas')).toHaveText('cursor-failure-ready');
      await expect(target.locator('.chart-status')).toHaveCount(0);
      await page.evaluate(() => window.pluginEmitters.unaffected({ axis: '_step', value: 1 }));
      await expect(target.locator('.chart-status')).toContainText('cursor fixture failure');
      await expect
        .poll(() => page.evaluate(() => window.pluginCalls.includes('cursor:cursor-failure')))
        .toBe(true);
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect(target.locator('.chart-status')).toHaveCount(0);
    },
  );
  await check(
    'superseded async create cannot destroy a newer renderer',
    async ({ page, target, mode, settled }) => {
      await mode('delayed-create');
      await expect.poll(() => page.evaluate(() => typeof window.releaseCreate)).toBe('function');
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await page.evaluate(() => window.releaseCreate());
      await settled();
      await expect
        .poll(() => page.evaluate(() => window.pluginCalls.includes('destroy:delayed-create')))
        .toBe(true);
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect(target.locator('.chart-status')).toHaveCount(0);
    },
  );
  await check(
    'delayed create rejection cannot overwrite a newer panel state',
    async ({ page, target, mode, settled }) => {
      await mode('delayed-create-failure');
      await expect.poll(() => page.evaluate(() => typeof window.rejectCreate)).toBe('function');
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await page.evaluate(() => window.rejectCreate());
      await settled();
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect(target.locator('.chart-status')).toHaveCount(0);
    },
  );
  await check(
    'delayed update rejection cannot overwrite a newer panel state',
    async ({ page, target, mode, settled }) => {
      await mode('delayed-update-failure');
      await expect.poll(() => page.evaluate(() => typeof window.rejectUpdate)).toBe('function');
      await mode('healthy');
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await page.evaluate(() => window.rejectUpdate());
      await settled();
      await expect(target.locator('.chart-canvas')).toHaveText('healthy-ready');
      await expect(target.locator('.chart-status')).toHaveCount(0);
    },
  );
  await check(
    'extensions mount at a custom panel point and at every panel point, with their options',
    async ({ page }) => {
      const rows = page.locator('[data-panel-id="rows"]');
      await expect(rows.locator('.extension-layer')).toHaveText(['mark:row-1', 'mark:row-2']);
      await expect(rows.locator('.extension-slot')).toHaveText(['slot:row-1', 'slot:row-2']);
      // The slot takes half the content's width on the right; the content keeps the rest.
      const [content, slot] = await Promise.all(
        ['.row-content', '.extension-slot'].map((selector) =>
          rows.locator(selector).first().evaluate((node) => node.getBoundingClientRect().toJSON()),
        ),
      );
      expect(Math.abs(slot.left - content.right)).toBeLessThan(1);
      expect(Math.abs(slot.width - content.width / 2)).toBeLessThan(1);
      expect(await page.evaluate(() => window.rowAspect)).toBe(3);
      // The plot area of an ordinary panel, with the panel's data and the extension's option.
      const extended = page.locator('[data-panel-id="extended"]');
      await expect(extended.locator('.extension-layer')).toHaveText('panel:1:bold');
      // The theme arrives resolved: randl's colour tokens, IBM Plex type and the type scale.
      await expect(extended.locator('.extension-layer')).toHaveAttribute('data-theme', 'false:true:true:12');
      await expect(extended.locator('.extension-slot')).toHaveText('slot:panel');
      await expect(extended.locator('.chart-canvas')).toHaveText('healthy-ready');
      // A panel that does not turn it on is unchanged.
      await expect(
        page.locator('[data-panel-id="unaffected"] .extension-layer'),
      ).toHaveCount(0);
    },
  );
  await check(
    'an extension draws the picture under the content in place of the media element\'s own',
    async ({ page }) => {
      const rows = page.locator('[data-panel-id="rows"]'),
        row = rows.locator('.row').first(),
        content = row.locator('.row-content'),
        image = content.locator('img'),
        layers = rows.locator('.extension-layer'),
        extended = page.locator('[data-panel-id="extended"]');
      await expect(layers).toHaveText(['mark:row-1', 'mark:row-2']);
      // Each extension's picture layer sits under the content: before it in the document, over
      // the same box as the layer over it.
      await expect(rows.locator('.extension-underlay > .extension-picture')).toHaveText([
        'picture:row-panel.row',
        'picture:row-panel.row',
      ]);
      expect(
        await row.evaluate((node) => {
          const box = (selector) => JSON.stringify(node.querySelector(selector).getBoundingClientRect());
          return [
            !!(
              node.querySelector('.extension-underlay').compareDocumentPosition(node.querySelector('.row-content')) &
              Node.DOCUMENT_POSITION_FOLLOWING
            ),
            box('.extension-underlay') === box('.extension-overlay'),
            box('.extension-underlay') === box('.row-content'),
          ];
        }),
      ).toEqual([true, true, true]);
      const shown = () =>
        Promise.all([
          image.evaluate((node) => node.style.objectPosition),
          content.evaluate((node) => node.style.backgroundColor),
          layers.evaluateAll((nodes) => nodes.map((node) => node.dataset.replaced)),
          extended.locator('.extension-layer').evaluate((node) => node.dataset.replaced),
        ]);
      expect(await shown()).toEqual(['left top', 'rgb(1, 2, 3)', ['false', 'false'], 'false']);
      // Asked for, the media's picture moves far outside its box and the content's background
      // clears, while the element stays. Only the row with a picture reports it replaced, and
      // the host's own panel point shows the panel's content as it is.
      await page.evaluate(() => {
        for (const ask of window.rowPictures) ask(true);
      });
      await expect
        .poll(shown)
        .toEqual(['-100000px -100000px', 'transparent', ['true', 'false'], 'false']);
      await expect(image).toHaveCount(1);
      // Withdrawn, the element's own values return.
      await page.evaluate(() => {
        for (const ask of window.rowPictures) ask(false);
      });
      await expect.poll(shown).toEqual(['left top', 'rgb(1, 2, 3)', ['false', 'false'], 'false']);
      // An extension that fails after asking for the picture no longer hides the media's.
      await page.evaluate(() => {
        for (const fail of window.rowFailures) fail();
      });
      await expect.poll(() => page.evaluate(() => window.rowFailed || 0)).toBeGreaterThan(0);
      await expect.poll(shown).toEqual(['left top', 'rgb(1, 2, 3)', ['false', 'false'], 'false']);
      // The failure settles: the host does not keep updating the failed extension.
      const failures = await page.evaluate(() => window.rowFailed);
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.rowFailed)).toBeLessThanOrEqual(failures + 2);
    },
  );
  console.log(
    JSON.stringify({ pluginLifecycleChecks: passed, actualPanel: true, actualRegistry: true }),
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  await rm(directory, { recursive: true, force: true });
}

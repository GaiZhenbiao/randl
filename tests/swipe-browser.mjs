import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';

// Swiping between a section's pages of panels with the browser's own scrolling: touch drags and
// touchpad scrolls move the pages with the finger and settle on a page; a Coverflow panel in
// the section keeps its own swipes.
// npm run build
// PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome node tests/swipe-browser.mjs
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-swipe-'));
let server, browser;
const errors = [];
const checks = [];
try {
  server = await createServer(directory);
  const runs = [];
  for (let index = 0; index < 6; index++) {
    const run = await server.db.call('upsert', {
      entity: 'test',
      project: 'pages',
      name: 'run-' + index,
      displayName: 'Run ' + index,
      config: {},
    });
    await server.db.call('ingest', run.id, {
      files: {
        'wandb-history.jsonl': {
          offset: 0,
          content: Array.from({ length: 20 }, (_, step) =>
            JSON.stringify({ _step: step, a: step * index, b: index / (step + 1), c: step }),
          ),
        },
      },
      complete: true,
      exitcode: 0,
    });
    runs.push(run.id);
  }
  // Six panels, two to a page: three pages. The first is a Coverflow.
  const view = await server.tools.execute('view_create', {
    project: 'test/pages',
    name: 'Pages',
    body: {
      generation: 'manual',
      visible: runs,
      solo: [],
      sections: [
        { id: 'paged', name: 'Paged' },
        { id: 'rows', name: 'Rows' },
        { id: 'after', name: 'After' },
      ],
      sectionLayouts: {
        paged: { width: 600, height: 300, rows: 1 },
        rows: { width: 600, height: 200, rows: 2 },
        after: { width: 600, height: 200, rows: 1 },
      },
      panels: [
        {
          id: 'flow',
          plugin: 'line',
          metric: 'a',
          title: 'Flow',
          section: 'paged',
          settings: { layout: 'coverflow' },
        },
        ...['a', 'b', 'c', 'a', 'b'].map((metric, index) => ({
          id: 'p' + index,
          plugin: 'line',
          metric,
          title: 'Panel ' + index,
          section: 'paged',
        })),
        // Two columns of two rows: a full first page and a second of one row.
        ...['a', 'b', 'c', 'a', 'b'].map((metric, index) => ({
          id: 'r' + index,
          plugin: 'line',
          metric,
          title: 'Row panel ' + index,
          section: 'rows',
        })),
        ...['a', 'b'].map((metric, index) => ({
          id: 'after' + index,
          plugin: 'line',
          metric,
          title: 'After panel ' + index,
          section: 'after',
        })),
      ],
    },
  });
  const origin = await listen(server);
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/test/pages/workspace?view=${view.id}`);
  const section = page.locator('section.metric-section[data-section-id="paged"]'),
    grid = section.locator('.section-grid'),
    label = section.locator('.section-page'),
    pageAt = (index) => grid.locator(`.charts[data-page="${index}"]`),
    // The pages scroll with the browser's own scrolling, which marks them while they move.
    pages = grid.locator('.section-pages');
  await expect(label).toHaveText('1–2');
  await expect(section.locator('[data-panel-id="p0"] canvas').first()).toBeVisible();
  const unit = (await grid.evaluate((node) => node.clientWidth)) + 32,
    // How far the current page sits from its place in the section.
    shift = () =>
      grid.evaluate(
        (node) =>
          node.querySelector('.charts.current').getBoundingClientRect().left -
          node.getBoundingClientRect().left,
      ),
    rest = () => expect(pages).not.toHaveClass(/swiping/),
    cdp = await page.context().newCDPSession(page);
  // A touch drag on a panel's header takes the pages with the finger, the next page beside the
  // current one; released past halfway, they settle on the next page. (On a chart, horizontal
  // drags read its values.)
  async function drag(from, pagesMoved, during) {
    const box = await from.boundingBox(),
      x = box.x + box.width * 0.8,
      y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x - 10, y }],
    });
    for (let tenth = 1; tenth <= 10; tenth++)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x - 10 - (pagesMoved * unit * tenth) / 10, y }],
      });
    await during?.();
    await page.waitForTimeout(300);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await drag(section.locator('[data-panel-id="p0"] .chart-header'), 0.6, async () => {
    await expect(pages).toHaveClass(/swiping/);
    await expect(pageAt(1)).toHaveCSS('visibility', 'visible');
    await expect.poll(shift).toBeLessThan(-0.55 * unit);
    assert.ok((await shift()) > -0.65 * unit, String(await shift()));
    await expect(label).toHaveText('1–2');
  });
  await expect(label).toHaveText('3–4');
  await rest();
  await expect(section.locator('[data-panel-id="p1"]')).toBeVisible();
  // A drag that moves too little, released still, stays on its page.
  await drag(section.locator('[data-panel-id="p1"] .chart-header'), 0.3);
  await rest();
  await expect(label).toHaveText('3–4');
  checks.push('a touch drag moves the pages with the finger and settles on the nearest page');

  // Past the last page the pages go no farther (the browser's rubber band aside).
  await page.getByRole('button', { name: 'Next panels in Paged', exact: true }).click();
  await expect(label).toHaveText('5–6');
  await rest();
  const shifts = [];
  await drag(section.locator('[data-panel-id="p3"] .chart-header'), 0.5, async () => {
    shifts.push(await shift());
  });
  assert.ok(shifts[0] <= 0 && shifts[0] > -0.5 * unit * 0.6, 'goes no farther: ' + shifts);
  await expect(label).toHaveText('5–6');
  await rest();
  checks.push('past the last page the pages go no farther');

  // A horizontal touchpad scroll pages the same way; a vertical one scrolls the page.
  const box = await section.locator('[data-panel-id="p3"]').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(-(unit * 1.1), 0);
  await expect(label).toHaveText('3–4');
  await rest();
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(200);
  await expect(label).toHaveText('3–4');
  checks.push('horizontal touchpad scrolls page; vertical ones do not');

  // The page buttons move the pages as a swipe settles: the next page slides in beside the
  // current one. Each frame's shift and section height, while `action` runs.
  const frames = (target, action) =>
    Promise.all([
      target.evaluate(
        (node) =>
          new Promise((resolve) => {
            const values = [],
              start = performance.now();
            const tick = () => {
              values.push({
                shift:
                  node.querySelector('.charts.current').getBoundingClientRect().left -
                  node.getBoundingClientRect().left,
                height: node.getBoundingClientRect().height,
              });
              if (performance.now() - start < 700) requestAnimationFrame(tick);
              else resolve(values);
            };
            requestAnimationFrame(tick);
          }),
      ),
      action(),
    ]).then(([values]) => values);
  const moving = await frames(grid, () =>
    page.getByRole('button', { name: 'Previous panels in Paged', exact: true }).click(),
  );
  await expect(label).toHaveText('1–2');
  await rest();
  // The page that becomes current does so once they settle; meanwhile they move together.
  const between = moving.filter(
    (frame) => Math.abs(frame.shift) > 0.1 * unit && Math.abs(frame.shift) < 0.9 * unit,
  );
  assert.ok(between.length >= 3, 'the pages slide: ' + JSON.stringify(moving.map((f) => f.shift)));
  checks.push('the page buttons slide the pages');
  // A page with fewer rows: the section's height moves to it with the pages, and back.
  const rowsSection = page.locator('section.metric-section[data-section-id="rows"]'),
    rowsGrid = rowsSection.locator('.section-grid'),
    rowsPages = rowsGrid.locator('.section-pages'),
    rowsLabel = rowsSection.locator('.section-page');
  await rowsSection.scrollIntoViewIfNeeded();
  await expect(rowsLabel).toHaveText('1–4');
  const tall = (await rowsGrid.boundingBox()).height;
  const shrinking = await frames(rowsGrid, () =>
    page.getByRole('button', { name: 'Next panels in Rows', exact: true }).click(),
  );
  await expect(rowsLabel).toHaveText('5–5');
  await expect(rowsPages).not.toHaveClass(/swiping/);
  const short = (await rowsGrid.boundingBox()).height;
  assert.ok(short < tall * 0.7, `${short} < ${tall}`);
  const heights = shrinking.map((frame) => frame.height);
  assert.ok(
    heights.filter((height) => height < tall - 10 && height > short + 10).length >= 3,
    'the height moves: ' + heights,
  );
  for (let index = 1; index < heights.length; index++)
    assert.ok(heights[index] <= heights[index - 1] + 0.5, 'shrinks steadily: ' + heights);
  assert.ok(Math.abs(heights.at(-1) - short) < 1, heights.at(-1) + ' ends at ' + short);
  const growing = (
    await frames(rowsGrid, () =>
      page.getByRole('button', { name: 'Previous panels in Rows', exact: true }).click(),
    )
  ).map((frame) => frame.height);
  assert.ok(
    growing.filter((height) => height > short + 10 && height < tall - 10).length >= 3,
    'the height moves back: ' + growing,
  );
  await expect(rowsPages).not.toHaveClass(/swiping/);
  assert.ok(Math.abs((await rowsGrid.boundingBox()).height - tall) < 1);
  checks.push("a page with fewer rows: the section's height moves with the pages");
  // Other sections keep their compositor layers while a section's pages move: a chart moved
  // into or out of a layer is drawn again, which flickers.
  const afterSection = page.locator('section.metric-section[data-section-id="after"]');
  await expect(afterSection.locator('canvas').first()).toBeVisible();
  const turn = async () => {
    for (const name of ['Next panels in Rows', 'Previous panels in Rows']) {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(rowsPages).toHaveClass(/swiping/);
      await expect(rowsPages).not.toHaveClass(/swiping/);
    }
  };
  await turn();
  await cdp.send('DOM.getDocument', { depth: -1 });
  const trees = [];
  const record = (event) => trees.push(event.layers || []);
  cdp.on('LayerTree.layerTreeDidChange', record);
  await cdp.send('LayerTree.enable');
  await page.waitForTimeout(200);
  await turn();
  await turn();
  await cdp.send('LayerTree.disable');
  cdp.off('LayerTree.layerTreeDidChange', record);
  const changed = new Set();
  for (let index = 1; index < trees.length; index++) {
    const before = new Map(trees[index - 1].map((layer) => [layer.layerId, layer.backendNodeId])),
      after = new Map(trees[index].map((layer) => [layer.layerId, layer.backendNodeId]));
    for (const [id, node] of after) if (!before.has(id) && node) changed.add(node);
    for (const [id, node] of before) if (!after.has(id) && node) changed.add(node);
  }
  const outside = [];
  for (const backendNodeId of changed) {
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId }).catch(() => null);
    if (!resolved) continue;
    const { result } = await cdp.send('Runtime.callFunctionOn', {
      objectId: resolved.object.objectId,
      functionDeclaration: `function () {
        const element = this.nodeType === 1 ? this : this.parentElement;
        if (!element?.isConnected || element.closest('[data-section-id="rows"]')) return '';
        return (element.closest('[data-section-id]')?.dataset.sectionId || 'page') + ' ' +
          element.nodeName + '.' + String(element.className);
      }`,
      returnByValue: true,
    });
    if (result.value) outside.push(result.value);
  }
  assert.ok(trees.length > 2, 'the layer tree was recorded: ' + trees.length);
  assert.deepEqual(outside, [], 'layers outside the moving section changed');
  checks.push("other sections keep their layers while a section's pages move");
  // A panel menu opens whole over the sections, outside the section whose pages scroll (which
  // clips what reaches past it), its every item on top.
  const lastRow = rowsSection.locator('[data-panel-id="r2"]');
  await lastRow.hover();
  await lastRow.getByRole('button', { name: 'Panel actions', exact: true }).click();
  const menu = page.locator('.panel-actions-menu'),
    items = menu.locator('.bx--overflow-menu-options__btn');
  await expect(items.last()).toBeVisible();
  assert.equal(await menu.evaluate((node) => !!node.closest('[data-section-id]')), false);
  for (const item of await items.all()) {
    const box = await item.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 900, 'in view: ' + JSON.stringify(box));
    assert.ok(
      await item.evaluate(
        (element, [x, y]) => element.contains(document.elementFromPoint(x, y)),
        [box.x + box.width / 2, box.y + box.height / 2],
      ),
      'the menu is on top',
    );
  }
  await page.keyboard.press('Escape');
  checks.push('a panel menu opens whole over the sections');
  // The pages beside the current one stay mounted: turning back and forth moves charts that
  // are drawn already, rather than building them again. Those beside are hidden at rest.
  await expect(rowsGrid.locator('.charts[data-page="1"]')).toHaveCSS('visibility', 'hidden');
  const canvasesOf = () =>
    rowsGrid.evaluate((node) => {
      window.rowCanvases ??= new WeakMap();
      return [...node.querySelectorAll('canvas')].map((canvas) => {
        if (!window.rowCanvases.has(canvas)) window.rowCanvases.set(canvas, Math.random());
        return window.rowCanvases.get(canvas);
      });
    });
  const kept = await canvasesOf();
  await turn();
  assert.deepEqual(await canvasesOf(), kept, 'the same charts stay drawn');
  checks.push('turning pages keeps the charts beside the current page drawn');
  // Panels draw half a screen before they come into view.
  await page.evaluate(() => (document.querySelector('main').scrollTop = 0));
  const afterTop = await afterSection.evaluate((node) => node.getBoundingClientRect().top),
    fresh = await browser.newPage({
      viewport: { width: 1440, height: Math.round(afterTop - 250) },
    });
  fresh.on('pageerror', (error) => errors.push(error.message));
  await fresh.goto(`${origin}/test/pages/workspace?view=${view.id}`);
  const below = fresh.locator('section.metric-section[data-section-id="after"]');
  await expect(below.locator('[data-panel-id="after0"] canvas').first()).toBeAttached();
  const ahead = await below.evaluate((node) => node.getBoundingClientRect().top - innerHeight);
  assert.ok(ahead > 200 && ahead < 0.5 * (afterTop - 250), 'below the screen: ' + ahead);
  await fresh.close();
  checks.push('panels draw before they come into view');
  // A live update that changes no data and no colors redraws no chart.
  await rowsSection.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    window.clears = 0;
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      window.clears++;
      return clear.apply(this, args);
    };
  });
  await cdp.send('Network.enable');
  const arrived = new Promise((resolve) =>
    cdp.on('Network.eventSourceMessageReceived', (event) => {
      if (event.data.includes(runs[0])) resolve();
    }),
  );
  server.live.changedRun(runs[0]);
  await arrived;
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => window.clears), 0, 'charts redrew');
  await cdp.send('Network.disable');
  checks.push('a live update without changes redraws no chart');
  // Under reduced motion the buttons change the page at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const still = await frames(rowsGrid, () =>
    page.getByRole('button', { name: 'Next panels in Rows', exact: true }).click(),
  );
  await expect(rowsLabel).toHaveText('5–5');
  assert.ok(
    still.every((frame) => frame.shift === 0),
    'no slide: ' + still.map((f) => f.shift),
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  checks.push('reduced motion changes the page at once');

  // A swipe on the Coverflow panel moves its runs, not the section's pages.
  await section.scrollIntoViewIfNeeded();
  await expect(label).toHaveText('1–2');
  const slide = section.locator('.carousel-slide');
  await expect(slide).toHaveAttribute('aria-label', /^1 of 6: /);
  await expect.poll(() => slide.evaluate((el) => el.style.transform)).toBe('none');
  // Past half an item's scroll, so the scroll snaps to the next one; a drag of a share of the
  // section's width can pass more than one item and snap beyond it.
  const pitch = await section
    .locator('.carousel-stage .swipe-snap')
    .nth(1)
    .evaluate((snap) => parseFloat(snap.style.left));
  await drag(slide, (0.6 * pitch) / unit);
  await expect(slide).toHaveAttribute('aria-label', /^2 of 6: /);
  await expect(label).toHaveText('1–2');
  await rest();
  const stage = section.locator('.carousel-stage'),
    stageBox = await stage.boundingBox();
  await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
  await page.mouse.wheel(stageBox.width * 0.3, 0);
  await expect(slide).toHaveAttribute('aria-label', /^3 of 6: /);
  await expect(label).toHaveText('1–2');
  checks.push('a Coverflow panel in the section keeps its own swipes');

  // Coverflow's previous and next buttons show to a hovering mouse, not after a touchpad or
  // touch gesture until the mouse moves again.
  const next = section.getByRole('button', { name: 'Next item', exact: true }),
    shown = () => next.evaluate((el) => getComputedStyle(el).opacity);
  await page.mouse.move(stageBox.x + stageBox.width / 2 + 5, stageBox.y + stageBox.height / 2);
  await expect.poll(shown).toBe('1');
  await page.mouse.wheel(stageBox.width * 0.3, 0);
  await expect(slide).toHaveAttribute('aria-label', /^4 of 6: /);
  await expect.poll(shown).toBe('0');
  await page.mouse.move(stageBox.x + stageBox.width / 2 + 20, stageBox.y + stageBox.height / 2);
  await expect.poll(shown).toBe('1');
  await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y - 200);
  await expect.poll(shown).toBe('0');
  checks.push("Coverflow's buttons show to a hovering mouse, not after gestures");
  await cdp.detach();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks }, null, 2));
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}

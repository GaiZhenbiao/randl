import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

// Panel extensions (docs/reference/panel-extensions.md): which extensions show at an item and
// where the content and the slots go.
const js = ts.transpileModule(
  await readFile(new URL('../frontend/src/extensions/layout.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
).outputText;
const { extensionStates, activeSlots, compositeAspect, placeSlots, fitPicture } = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
);

test('an extension shows where its data asks for it or the viewer turns it on', () => {
  const marks = {
      id: 'marks',
      enabled: true,
      formats: [1, 2],
      slots: [{ name: 'strip', edge: 'bottom', size: 0.25 }],
    },
    gauge = { id: 'gauge', enabled: true, formats: [1] },
    off = { id: 'off-one', enabled: false, formats: [1] };
  const states = (declared, choices) =>
    Object.fromEntries(
      extensionStates([marks, gauge, off], declared, choices).map(({ id, state }) => [id, state]),
    );
  // Nothing asks: data-free extensions stay idle until turned on.
  assert.deepEqual(states({}, {}), { marks: 'idle', gauge: 'idle', 'off-one': 'idle' });
  assert.deepEqual(states({}, { gauge: true }), { marks: 'idle', gauge: 'on', 'off-one': 'idle' });
  // Declared with a format it reads: on, unless the viewer turned it off.
  assert.deepEqual(states({ marks: 2 }, {}).marks, 'on');
  assert.deepEqual(states({ marks: 2 }, { marks: false }).marks, 'off');
  assert.deepEqual(states({ marks: 2 }, { marks: null }).marks, 'on');
  assert.deepEqual(states({}, { gauge: null }).gauge, 'idle');
  // A format it does not read, a disabled extension, and one not installed for this panel each
  // say so; turning them on does not hand them data they cannot read.
  assert.deepEqual(states({ gauge: 3 }, { gauge: true }).gauge, 'format');
  assert.deepEqual(states({ 'off-one': 1 }, {})['off-one'], 'disabled');
  assert.deepEqual(states({ elsewhere: 1 }, {}).elsewhere, 'missing');
  assert.deepEqual(
    extensionStates([], { elsewhere: 4 }).map(({ id, state, format }) => [id, state, format]),
    [['elsewhere', 'missing', 4]],
  );
  // Slots follow the placement setting, else the manifest's edge.
  const on = extensionStates([marks, gauge], { marks: 1, gauge: 1 });
  assert.deepEqual(activeSlots(on), [{ id: 'marks/strip', edge: 'bottom', size: 0.25 }]);
  assert.deepEqual(activeSlots(on, { 'marks/strip': 'right' }), [
    { id: 'marks/strip', edge: 'right', size: 0.25 },
  ]);
  assert.deepEqual(activeSlots(extensionStates([marks], {}, { marks: false })), []);
});

test('slots sit around the content, which keeps its aspect', () => {
  const below = [{ id: 'a', edge: 'bottom', size: 0.25 }],
    right = [{ id: 'a', edge: 'right', size: 0.5 }];
  // A 2:1 picture with a quarter-height slot below is 2:1.25 together.
  assert.equal(compositeAspect(2, below), 2 / 1.25);
  assert.equal(compositeAspect(2, right), 3);
  assert.equal(compositeAspect(2, []), 2);
  // In a box of exactly the composite aspect, nothing is left over.
  assert.deepEqual(placeSlots({ width: 400, height: 250 }, below, 2), {
    content: { left: 0, top: 0, width: 400, height: 200 },
    slots: { a: { left: 0, top: 200, width: 400, height: 50 } },
  });
  // A wider box centres the whole; the slot stays beside the content.
  assert.deepEqual(placeSlots({ width: 600, height: 250 }, below, 2), {
    content: { left: 100, top: 0, width: 400, height: 200 },
    slots: { a: { left: 100, top: 200, width: 400, height: 50 } },
  });
  // Slots on one edge stack outwards in order; left and top come before the content.
  const placed = placeSlots(
    { width: 300, height: 100 },
    [
      { id: 'a', edge: 'left', size: 0.5 },
      { id: 'b', edge: 'left', size: 0.5 },
      { id: 'c', edge: 'top', size: 0.25 },
    ],
    1.5,
  );
  assert.deepEqual(placed.content, { left: 150, top: 20, width: 120, height: 80 });
  assert.deepEqual(placed.slots.a, { left: 90, top: 20, width: 60, height: 80 });
  assert.deepEqual(placed.slots.b, { left: 30, top: 20, width: 60, height: 80 });
  assert.deepEqual(placed.slots.c, { left: 150, top: 0, width: 120, height: 20 });
  // Without an aspect (a chart that fills its area), the content takes what slots leave.
  assert.deepEqual(placeSlots({ width: 300, height: 100 }, right).content, {
    left: 0,
    top: 0,
    width: 200,
    height: 100,
  });
  // Letterboxing of a picture inside its box.
  assert.deepEqual(fitPicture({ width: 400, height: 400 }, { width: 800, height: 400 }), {
    left: 0,
    top: 100,
    width: 400,
    height: 200,
  });
  // Cover fills the box and crops the overflow.
  assert.deepEqual(fitPicture({ width: 400, height: 400 }, { width: 800, height: 400 }, 'cover'), {
    left: -200,
    top: 0,
    width: 800,
    height: 400,
  });
  assert.deepEqual(fitPicture({ width: 400, height: 300 }, { width: 0, height: 0 }), {
    left: 0,
    top: 0,
    width: 400,
    height: 300,
  });
});

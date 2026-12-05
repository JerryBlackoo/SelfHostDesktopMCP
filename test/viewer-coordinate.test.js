import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imagePoint } from '../apps/desktop-viewer/modules/image-viewer.js';

test('viewer maps panned and zoomed image coordinates and rejects its margins', () => {
  const rect = { left: -310, top: -220, width: 1200, height: 800 };
  assert.deepEqual(imagePoint(rect, 290, 180), { x: 0.5, y: 0.5 });
  assert.deepEqual(imagePoint(rect, rect.left, rect.top), { x: 0, y: 0 });
  assert.equal(imagePoint(rect, -311, 180), null);
  assert.equal(imagePoint(rect, 290, 581), null);
  assert.equal(imagePoint({ ...rect, width: 0 }, 0, 0), null);
});

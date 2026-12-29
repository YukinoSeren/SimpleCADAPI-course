const assert = require('node:assert/strict');
const test = require('node:test');
const isContourPixel = require('./contour-pixel.cjs');

// M-05 main, x=0 section seen edge-on. Coordinates are CSS pixel centres.
const box = [556.34375, 262.56, 556.34375, 532.36];

test('counts the original orange stroke and its lighter neighbour', () => {
  assert.ok(isContourPixel(241, 168, 66, 557.5, 300.5, box));
  assert.ok(isContourPixel(230, 159, 119, 555.5, 300.5, box));
});

test('both columns can be antialiased across the Intel UHD range from PR #46', () => {
  for (const x of [555.5, 557.5]) {
    for (const r of [228, 233]) {
      for (const g of [156, 160]) {
        for (const b of [111, 120]) {
          assert.ok(isContourPixel(r, g, b, x, 300.5, box), [r, g, b, x].join(','));
        }
      }
    }
  }
});

test('rejects weak colour contrast, grid red, label yellow and neutral surfaces', () => {
  for (const rgb of [[230, 139, 119], [255, 100, 114], [255, 215, 80], [230, 230, 230]]) {
    assert.equal(isContourPixel(...rgb, 555.5, 300.5, box), false, rgb.join(','));
  }
});

test('keeps the RGB bounds exclusive', () => {
  for (const rgb of [[220, 159, 119], [241, 80, 40], [241, 187, 66], [230, 159, 130]]) {
    assert.equal(isContourPixel(...rgb, 555.5, 300.5, box), false, rgb.join(','));
  }
});

test('orange outside the projected contour plus 3 CSS px does not count', () => {
  for (const [x, y] of [[553, 300], [560, 300], [556, 259], [556, 536]]) {
    assert.equal(isContourPixel(230, 159, 119, x, y, box), false);
  }
});

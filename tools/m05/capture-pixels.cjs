// Independent checks on the downloaded PNG and the base pixels copied before
// IA-06 drew the label. Re-run with node capture-pixels.cjs <case directory>.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('playwright-core/lib/utilsBundle');

function read(file, size) {
  const bytes = fs.readFileSync(file);
  const { width, height, data } = PNG.sync.read(bytes, { checkCRC: true });
  assert.deepEqual([width, height], size);
  return { data, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// Column-major Three matrices. Start with part-local CAD millimetres.
function project(frame, id, [x, y, z]) {
  let point = [x / 1000, z / 1000, -y / 1000, 1];
  const pose = new Map(frame.poses).get(id);
  for (const matrix of [pose.display, frame.root, frame.camera.viewMatrix, frame.camera.projectionMatrix]) {
    point = [0, 1, 2, 3].map(row => point.reduce((n, v, col) => n + matrix[col * 4 + row] * v, 0));
  }
  const { widthCss, heightCss } = frame.viewport;
  return [widthCss * (1 + point[0] / point[3]) / 2, heightCss * (1 - point[1] / point[3]) / 2];
}

// A real rim must leave a dark stroke near the projected samples. Use the
// two uncut, displaced countersinks as independent controls on the shell pose.
function rim(frame, data, node, cx, y, radius) {
  const { drawingBuffer: [w, h], widthCss, heightCss } = frame.viewport;
  let hits = 0, visible = 0;
  const samples = 48;
  for (let i = 0; i < samples; i++) {
    const a = Math.PI * 2 * i / samples;
    const [u, v] = project(frame, node, [cx + radius * Math.cos(a), y, radius * Math.sin(a)]);
    const col = Math.floor(u * w / widthCss), row = Math.floor(v * h / heightCss);
    if (col < 2 || col >= w - 2 || row < 2 || row >= h - 2) continue;
    visible++;
    let found = false;
    for (let x = col - 2; x <= col + 2; x++) {
      for (let py = row - 2; py <= row + 2; py++) {
        const at = (py * w + x) * 4;
        if (Math.max(data[at], data[at + 1], data[at + 2]) < 110) found = true;
      }
    }
    if (found) hits++;
  }
  return { centerCss: project(frame, node, [cx, y, 0]), samples, visible, hits };
}

function auditPixels(folder, record) {
  const { frame, annotations, tips, contours } = record;
  const { drawingBuffer, widthCss, heightCss, originCss } = frame.viewport;
  const [width, height] = drawingBuffer;
  const sx = width / widthCss, sy = height / heightCss;
  const image = read(path.join(folder, 'course.png'), drawingBuffer);
  const base = read(path.join(folder, 'course-base.png'), drawingBuffer);
  const note = annotations.visible[0], body = note.nodeId;
  const [shell, pose] = frame.poses.find(([name]) => name.endsWith('/shell'));
  const shellMm = 1000 * Math.hypot(...[12, 13, 14].map(i => pose.display[i] - pose.assembled[i]));
  const rims = {
    right: rim(frame, image.data, body, 12, 2.5, 1.35),
    left: rim(frame, image.data, body, -12, 2.5, 1.35),
    shellLeft: rim(frame, image.data, shell, -12, 0.5, 2.7),
    shellRight: rim(frame, image.data, shell, 12, 0.5, 2.7),
  };
  const [ax, ay] = project(frame, body, note.localCadPointMm);
  const [lx, ly] = note.labelCss;
  const halfW = note.labelBox.widthPx / 2, halfH = note.labelBox.heightPx / 2;
  const [tx, ty] = tips[0].map((v, i) => v - originCss[i]);
  const projectionErrorCss = Math.hypot(ax - tx, ay - ty);
  // The -Y camera views the x=0 section edge-on. Check the orange pixels
  // against the projected kernel contour, not just a global colour count.
  const points = contours.flatMap(c => c.samples_3d.map(p => project(frame, body, p)));
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  let contourPixels = 0, highlight = 0, handle = 0, dimension = 0;
  let changed = 0, outside = 0, ink = 0, yellow = 0, tipErrorCss = Infinity;
  for (let i = 0; i < image.data.length; i += 4) {
    const x = (i / 4 % width + 0.5) / sx, y = (Math.floor(i / 4 / width) + 0.5) / sy;
    const r = image.data[i], g = image.data[i + 1], b = image.data[i + 2];
    if (image.data[i + 3] !== 255) throw Error('Unexpected alpha in course.png');
    if (r < 45 && g > 90 && b > 135) handle++;
    if (Math.abs(r - 118) < 12 && Math.abs(g - 237) < 12 && Math.abs(b - 250) < 12) dimension++;
    if (r > 220 && g > 80 && g < 187 && b < 108 &&
        x >= box[0] - 3 && x <= box[2] + 3 && y >= box[1] - 3 && y <= box[3] + 3) contourPixels++;
    const raw = base.data;
    if (r === raw[i] && g === raw[i + 1] && b === raw[i + 2] && raw[i + 3] === 255) {
      if (r > 185 && g > 70 && g < 180 && b < 85 && Math.hypot(x - ax, y - ay) < 55) highlight++;
      continue;
    }
    changed++;
    const dx = Math.abs(x - lx), dy = Math.abs(y - ly);
    if (dx < halfW - 2 && dy < halfH - 2) {
      if (Math.max(r, g, b) < 135) ink++;
      if (r > 205 && g > 170 && b < 170) yellow++;
    }
    if (r > 175 && r - b > 65 && g - b > 40) {
      tipErrorCss = Math.min(tipErrorCss, Math.hypot(x - tx, y - ty));
    }
    const t = Math.max(0, Math.min(1, ((x - ax) * (lx - ax) + (y - ay) * (ly - ay)) /
      ((lx - ax) ** 2 + (ly - ay) ** 2)));
    const arrowDist = Math.hypot(x - ax - t * (lx - ax), y - ay - t * (ly - ay));
    if ((dx > halfW + 2 || dy > halfH + 2) && arrowDist > 6) outside++;
  }
  const result = {
    sha256: image.sha256, baseSha256: base.sha256, drawingBuffer, shellMm, rims,
    contourBoxCss: box, contourPixels, highlight, handle, dimension, changed, outside, ink, yellow,
    projectionErrorCss, tipErrorCss,
  };
  assert.ok(Math.abs(shellMm - 45) < 0.01, 'Expected a 45 mm step');
  assert.ok(rims.right.hits >= 36 && rims.left.visible === 48 && rims.left.hits <= 4, JSON.stringify(rims));
  for (const edge of [rims.shellLeft, rims.shellRight]) {
    assert.ok(edge.visible >= 12 && edge.hits >= edge.visible * 0.75, JSON.stringify(edge));
  }
  assert.ok(contourPixels > 50, JSON.stringify(result));
  assert.ok(ink > 4 && yellow > 24 && tipErrorCss <= 2 && projectionErrorCss < 0.1, JSON.stringify(result));
  assert.equal(highlight + handle + dimension + outside, 0, JSON.stringify(result));
  return result;
}

module.exports = auditPixels;
if (require.main === module) {
  const folder = process.argv[2];
  const record = JSON.parse(fs.readFileSync(path.join(folder, 'course-capture.json'), 'utf8'));
  const result = auditPixels(folder, record);
  assert.deepEqual(result, record.pixels);
  console.log(result);
}

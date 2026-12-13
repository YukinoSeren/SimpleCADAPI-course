// Start Vite, open /test/rendering/viewport.html with Playwright CLI, then run:
// playwright-cli run-code --filename test/rendering/viewport.playwright.cjs
async page => {
  const fixture = new URL('/test/rendering/viewport.html', page.url());
  const reports = [];
  for (const dpr of [1, 2]) {
    const context = await page.context().browser().newContext({ deviceScaleFactor: dpr, viewport: { width: 800, height: 600 } });
    try {
      for (const backend of ['WebGPU', 'WebGL2']) {
        const probe = await context.newPage();
        const issues = [];
        probe.on('pageerror', error => issues.push(error.message));
        probe.on('console', message => { if (message.type() === 'error') issues.push(message.text()); });
        try {
          fixture.search = backend === 'WebGL2' ? '?compare&webgl' : '?compare';
          await probe.goto(fixture.href);
          await probe.waitForFunction(() => window.firstSnapshotProbe || document.querySelector('#result')?.textContent !== 'running', null, { timeout: 15000 });
          const baseline = await probe.evaluate(() => window.firstSnapshotProbe);
          const screenshot = await probe.locator('#view canvas').screenshot();
          const displayed = await probe.evaluate(png => window.readSnapshotProbe(png), 'data:image/png;base64,' + screenshot.toString('base64'));
          await probe.evaluate(() => window.finishSnapshotProbe?.());
          await probe.waitForFunction(() => document.querySelector('#result')?.textContent !== 'running', null, { timeout: 15000 });
          const body = await probe.locator('#result').innerText();
          let data;
          try { data = JSON.parse(body); } catch { throw Error(body); }
          if (data.backend !== backend) throw Error('Requested ' + backend + ' but received ' + data.backend);
          const match = displayed.width === baseline.width && displayed.height === baseline.height &&
            ['top', 'bottom', 'background'].every(point => displayed[point].every((channel, i) => Math.abs(channel - baseline[point][i]) <= 1));
          if (!match) throw Error(`Exported pixels differ from the presented pixels: ${JSON.stringify({ baseline, displayed })}`);
          reports.push({ ...data, presentedPixelsMatch: true });
        } catch (error) {
          reports.push({ backend, dpr, error: error.message, issues: issues.slice(0, 4) });
        } finally {
          await probe.close();
        }
      }
    } finally {
      await context.close();
    }
  }
  if (reports.some(report => report.error)) throw Error(JSON.stringify(reports, null, 2));
  return reports;
}

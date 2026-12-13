// playwright-cli run-code --filename browser.cjs
async page => {
  const reports = [];
  const baseline = "http://127.0.0.1:18761";
  for (const forceGL of [false, true]) {
    for (const dpr of [1, 2]) {
      const context = await page.context().browser().newContext({
        viewport: { width: 1150, height: 820 }, deviceScaleFactor: dpr,
      });
      try {
        const cad = await context.newPage();
        await cad.route("**/assets/index-*.js", async route => {
          const response = await route.fetch();
          const js = await response.text();
          const marker = "this.rig=new pBe(this.engine),";
          if (!js.includes(marker)) throw Error("bundle differs from SDK 2.3.0.post1");
          await route.fulfill({
            response,
            body: js.replace(marker, marker + "globalThis.__cadProbeView=this,"),
          });
        });
        await cad.goto(forceGL ? baseline + "/?webgl" : baseline);
        await cad.waitForFunction(() => {
          const view = globalThis.__cadProbeView;
          return view?.engine.backend && view.engine.nodes.length > 0;
        }, null, { timeout: 20000 });
        const result = await cad.evaluate(async () => {
          const view = globalThis.__cadProbeView;
          const { engine, rig, raycaster } = view;
          const vec = (x, y, z) => rig.pose.position.set(x, y, z);
          const nodes = engine.nodes.map(n => ({ id: n.node_id, name: n.display_name }));
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          const png = engine.snapshotPng();
          if (!png?.startsWith("data:image/png")) throw Error("base PNG unavailable");
          const image = new Image();
          image.src = png;
          await image.decode();
          const rect = engine.domElement.getBoundingClientRect();
          const css = document.createElement("span");
          css.textContent = "CAD probe";
          css.style.cssText = "position:fixed;z-index:9999;color:#ff00ff;background:#ff00ff";
          css.style.left = rect.left + 180 + "px";
          css.style.top = rect.top + 140 + "px";
          document.body.append(css);
          engine.invalidate();
          const direct = new Image();
          direct.src = engine.snapshotPng();
          await direct.decode();
          const layer = document.createElement("canvas");
          layer.width = image.width;
          layer.height = image.height;
          const ctx = layer.getContext("2d");
          const sx = layer.width / rect.width, sy = layer.height / rect.height;
          ctx.drawImage(direct, 0, 0);
          const basePixels = ctx.getImageData(0, 0, layer.width, layer.height).data;
          const colors = new Set();
          ctx.drawImage(image, 0, 0);
          const idlePixels = ctx.getImageData(0, 0, layer.width, layer.height).data;
          const idleColors = new Set();
          ctx.clearRect(0, 0, layer.width, layer.height);
          ctx.drawImage(direct, 0, 0);
          for (let p = 0; p < basePixels.length; p += 4 * 59)
            colors.add(basePixels.slice(p, p + 4).join(","));
          for (let p = 0; p < idlePixels.length; p += 4 * 59)
            idleColors.add(idlePixels.slice(p, p + 4).join(","));
          const x = Math.round(180 * sx), y = Math.round(140 * sy);
          const read = () => Array.from(ctx.getImageData(x + 3, y + 3, 1, 1).data);
          const before = read();
          ctx.fillStyle = "#ff00ff";
          ctx.fillRect(x, y, 24 * sx, 16 * sy);
          ctx.fillStyle = "#000";
          ctx.font = (12 * sy) + "px sans-serif";
          ctx.fillText("A", x + 8 * sx, y + 13 * sy);
          const after = read();
          css.remove();
          if (after.join(",") !== "255,0,255,255") throw Error("composition coordinate probe failed");

          const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
          const frame = () => new Promise(requestAnimationFrame);
          const pose = rig.pose;
          const cancel = {};
          for (const [name, start] of [
            ["animateTo", () => rig.animateTo({ ...pose, position: pose.position.clone().multiplyScalar(1.2) }, 1100)],
            ["turnTo", () => rig.turnTo(vec(0, -1, 0), vec(0, 0, 1), 1100)],
          ]) {
            let done = false;
            start().then(() => { done = true; });
            await frame();
            await frame();
            rig.cancelAnimation();
            const stopped = rig.pose.position;
            await sleep(1200);
            cancel[name] = { waiterSettled: done, movedAfterCancel: rig.pose.position.distanceTo(stopped) > 1e-9 };
            rig.set(pose);
          }
          let natural = false;
          await rig.animateTo(pose, 10).then(() => { natural = true; });
          if (Object.values(cancel).some(x => x.waiterSettled || x.movedAfterCancel) || !natural)
            throw Error("unexpected camera cancellation control");

          const anchor = vec(0.012, 0.0025, 0.00135);
          const shell = nodes.find(node => node.id.endsWith("/shell"));
          const shellObject = shell && view.nodeObject(shell.id);
          const hits = [];
          if (shellObject) {
            engine.modelRoot.updateMatrixWorld(true);
            for (const origin of [vec(.012, -.12, .00135), vec(.012, .0025, -.12), vec(.012, -.09, -.09)]) {
              const distance = origin.distanceTo(anchor);
              raycaster.set(origin, anchor.clone().sub(origin).normalize());
              const hit = raycaster.intersectObject(shellObject, true)
                .find(h => (h.object.isMesh || h.object.isBatchedMesh) && h.distance < distance - 1e-6);
              if (hit) hits.push({ origin: origin.toArray(), anchor: anchor.toArray(),
                point: hit.point.toArray(), gapM: distance - hit.distance });
            }
          }
          return { backend: engine.backend, dpr: devicePixelRatio, nodes, cancel, natural,
            canvas: [rect.left, rect.top, rect.width, rect.height, layer.width, layer.height],
            pngDifferentColors: colors.size, idleDifferentColors: idleColors.size, coordinate: [x, y], directPixel: before,
            composedPixel: after, shellObject: !!shellObject, hits };
        });
        reports.push({ forceGL, ...result });
      } finally {
        await context.close();
      }
    }
  }
  return reports;
}

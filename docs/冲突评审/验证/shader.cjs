// playwright-cli run-code --filename shader.cjs
// Three pixels exercise the same comparisons in each actual fragment backend.
async page => {
  const report = await page.evaluate(async () => {
    const expected = [
      [0, 255, 0, 255], [255, 255, 0, 255], [255, 0, 255, 255],
    ];
    const glCanvas = document.createElement("canvas");
    glCanvas.width = 3;
    glCanvas.height = 1;
    const gl = glCanvas.getContext("webgl2");
    if (!gl) throw Error("no WebGL2");
    const program = gl.createProgram();
    const shaderSources = [
      [gl.VERTEX_SHADER, `#version 300 es
        void main() {
          vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
          gl_Position = vec4(p, 0.0, 1.0);
        }`],
      [gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        out vec4 color;
        void main() {
          int i = int(gl_FragCoord.x);
          float s = float(i - 1) * 0.0005;
          float dz = i == 0 ? 0.0 : (i == 1 ? 0.5e-6 : 2e-6);
          color = vec4(float(s >= 0.0), float(-s >= 0.0), float(dz > 1e-6), 1.0);
        }`],
    ];
    for (const [type, source] of shaderSources) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const glPixels = new Uint8Array(12);
    gl.readPixels(0, 0, 3, 1, gl.RGBA, gl.UNSIGNED_BYTE, glPixels);

    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw Error("no WebGPU adapter");
    const device = await adapter.requestDevice();
    const module = device.createShaderModule({ code: `
      @vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        return vec4f(select(-1.0, 3.0, i == 1u), select(-1.0, 3.0, i == 2u), 0.0, 1.0);
      }
      @fragment fn fragment(@builtin(position) p: vec4f) -> @location(0) vec4f {
        let i = i32(p.x);
        let s = f32(i - 1) * 0.0005;
        let dz = select(select(2e-6, 0.5e-6, i == 1), 0.0, i == 0);
        return vec4f(select(0.0, 1.0, s >= 0.0), select(0.0, 1.0, -s >= 0.0),
                     select(0.0, 1.0, dz > 1e-6), 1.0);
      }`
    });
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto", vertex: { module, entryPoint: "vertex" },
      fragment: { module, entryPoint: "fragment", targets: [{ format: "rgba8unorm" }] },
    });
    const image = device.createTexture({ size: [3, 1], format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const read = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const commands = device.createCommandEncoder();
    const pass = commands.beginRenderPass({ colorAttachments: [{ view: image.createView(),
      clearValue: [0, 0, 0, 1], loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(pipeline);
    pass.draw(3);
    pass.end();
    commands.copyTextureToBuffer({ texture: image }, { buffer: read, bytesPerRow: 256 }, [3, 1]);
    device.queue.submit([commands.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const gpuPixels = Array.from(new Uint8Array(read.getMappedRange(), 0, 12));
    const buffer = [Array.from(glPixels), gpuPixels];
    if (buffer.some(pixels => pixels.join(",") !== expected.flat().join(","))) {
      throw Error("unexpected classifications " + JSON.stringify(buffer));
    }
    read.unmap();
    device.destroy();
    return { WebGL2: buffer[0], WebGPU: buffer[1] };
  });
  return report;
}

/*
 * Simo 立方体 · 渲染器（WebGL1）
 *
 * 移植自 cube-ui/src/main/java/com/simo/audio/ui/cube/CubeRenderer.java：
 * 每帧五个通道，全部在 WebGL1（GLSL ES 1.00）里一一对应。
 *
 *   [1] interior  背壳 + 背棱            → texInterior（全分辨率、无深度）
 *   [2] blur      9 抽样高斯 × 4 趟       → texBlur   （1/2 分辨率）
 *   [3] glass     前表面 Snell 采样 + 表面项 → texScene（全分辨率）
 *                 + 能量核（加法）+ 星尘（加法）+ 正面棱线（加法）
 *   [4] bloom     亮部提取 → 高斯 × 2     → texBloom （1/4 分辨率）
 *   [5] mask       轮廓覆盖率（给 alpha 用，页面背景要透出来）
 *   [6] composite  scene + bloom，预乘 alpha → 默认 framebuffer
 *
 * [1] 不需要深度缓冲：凸体的背面在屏幕空间互不重叠，任一视线恰好穿过一次背面。
 * 所有可变状态只在渲染线程读写（宿主通过 setState 投递参数快照）。
 */
(function (global) {
  'use strict';

  const S = global.SimoCube;
  const SH = global.SimoShaders;

  // ══ 程序 ══
  function compile(gl, type, source, label) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error('[' + label + '] 着色器编译失败: ' + log);
    }
    return shader;
  }

  class Program {
    constructor(gl, vertexSource, fragmentSource, label) {
      this.gl = gl;
      this.label = label;
      this.program = gl.createProgram();
      const vs = compile(gl, gl.VERTEX_SHADER, vertexSource, label + '.vs');
      const fs = compile(gl, gl.FRAGMENT_SHADER, fragmentSource, label + '.fs');
      gl.attachShader(this.program, vs);
      gl.attachShader(this.program, fs);
      gl.linkProgram(this.program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(this.program);
        gl.deleteProgram(this.program);
        throw new Error('[' + label + '] 链接失败: ' + log);
      }
      this.uniforms = Object.create(null);
      this.attributes = Object.create(null);
    }

    use() {
      this.gl.useProgram(this.program);
      return this;
    }

    u(name) {
      let location = this.uniforms[name];
      if (location === undefined) {
        location = this.gl.getUniformLocation(this.program, name);
        this.uniforms[name] = location;
      }
      return location;
    }

    a(name) {
      let location = this.attributes[name];
      if (location === undefined) {
        location = this.gl.getAttribLocation(this.program, name);
        this.attributes[name] = location;
      }
      return location;
    }

    f1(name, value) {
      const location = this.u(name);
      if (location) this.gl.uniform1f(location, value);
    }

    f2(name, x, y) {
      const location = this.u(name);
      if (location) this.gl.uniform2f(location, x, y);
    }

    i1(name, value) {
      const location = this.u(name);
      if (location) this.gl.uniform1i(location, value);
    }

    v3(name, value) {
      const location = this.u(name);
      if (location) this.gl.uniform3f(location, value[0], value[1], value[2]);
    }

    v3f(name, x, y, z) {
      const location = this.u(name);
      if (location) this.gl.uniform3f(location, x, y, z);
    }

    m4(name, value) {
      const location = this.u(name);
      if (location) this.gl.uniformMatrix4fv(location, false, value);
    }

    dispose() {
      this.gl.deleteProgram(this.program);
      this.program = null;
    }
  }

  // ══ 离屏目标 ══
  class Target {
    constructor(gl, width, height) {
      this.gl = gl;
      this.width = Math.max(1, width);
      this.height = Math.max(1, height);
      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.width, this.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('离屏目标创建失败: 0x' + status.toString(16));
      }
    }

    bind() {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.viewport(0, 0, this.width, this.height);
    }

    dispose() {
      const gl = this.gl;
      gl.deleteFramebuffer(this.fbo);
      gl.deleteTexture(this.tex);
      this.fbo = null;
      this.tex = null;
    }
  }

  // ════ 渲染器 ════

  /** 目标帧率只是"要不要重绘"的上限，节奏由 params.speed 决定。 */
  class Renderer {
    constructor(canvas) {
      const gl = canvas.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
      if (!gl) throw new Error('WebGL 不可用');
      this.gl = gl;
      this.canvas = canvas;
      this.failure = null;

      this.params = S.params('IDLE');
      this.heading = 0;
      this.animTime = 0;
      this.innerAngle = 0;
      this.appliedScale = S.REFERENCE_SCALE;
      this.energyScale = 1;
      this.sizeScale = 1;
      this.width = 1;
      this.height = 1;
      this.pixelScale = 1;

      // 初值 = 待机姿态（34/22/−10），首帧就落在标准角度上。
      // 别把前面的刚度当成初值写进来：那样开场会从"翻倒"姿态甩进画面。
      this.yawSpring = new S.Spring(90, 1.0, 34);
      this.pitchSpring = new S.Spring(150, 0.85, 22);
      this.rollSpring = new S.Spring(150, 0.85, -10);

      this.maskTexel = new Float32Array(2);
      this.edgeWidth = -1;
      this.particleCount = -1;
      // 主题相关的观感系数：深色底用产品出厂值，浅色底由宿主压低（见 cube-stage.js）。
      this.bloomScale = 1;
      this.spillGain = 1.8;

      this.programs = {};
      this.targets = {};
      this.buffers = {};
      this._init();
    }

    _init() {
      const gl = this.gl;
      this.programs.interior = new Program(gl, SH.MESH_VERTEX, SH.INTERIOR_FRAGMENT, 'interior');
      this.programs.glass = new Program(gl, SH.MESH_VERTEX, SH.GLASS_FRAGMENT, 'glass');
      this.programs.edge = new Program(gl, SH.EDGE_VERTEX, SH.EDGE_FRAGMENT, 'edge');
      this.programs.core = new Program(gl, SH.CORE_VERTEX, SH.CORE_FRAGMENT, 'core');
      this.programs.particle = new Program(gl, SH.PARTICLE_VERTEX, SH.PARTICLE_FRAGMENT, 'particle');
      this.programs.blur = new Program(gl, SH.QUAD_VERTEX, SH.BLUR_FRAGMENT, 'blur');
      this.programs.bright = new Program(gl, SH.QUAD_VERTEX, SH.BRIGHT_FRAGMENT, 'bright');
      this.programs.mask = new Program(gl, SH.MASK_VERTEX, SH.MASK_FRAGMENT, 'mask');
      this.programs.composite = new Program(gl, SH.QUAD_VERTEX, SH.COMPOSITE_FRAGMENT, 'composite');

      const mesh = S.buildMesh();
      this.buffers.meshPosition = this._buffer(gl.ARRAY_BUFFER, mesh.positions);
      this.buffers.meshNormal = this._buffer(gl.ARRAY_BUFFER, mesh.normals);
      this.buffers.meshIndex = this._buffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
      this.meshIndexCount = mesh.indexCount;

      this.buffers.quad = this._buffer(gl.ARRAY_BUFFER, new Float32Array([
        -1, -1, 1, -1, -1, 1,
        -1, 1, 1, -1, 1, 1,
      ]));

      this.edgeBuffers = {position: gl.createBuffer(), normal: gl.createBuffer(), across: gl.createBuffer()};

      gl.clearColor(0, 0, 0, 0);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
    }

    _buffer(target, data) {
      const gl = this.gl;
      const buffer = gl.createBuffer();
      gl.bindBuffer(target, buffer);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return buffer;
    }

    /** 参数快照（跨线程不需要，但避免调用方后续改写影响渲染）。 */
    setParams(params) {
      this.params = params;
    }

    setEnergyScale(value) {
      this.energyScale = Math.max(0, Math.min(4, value));
    }

    setSizeScale(value) {
      this.sizeScale = Math.max(0.1, Math.min(2, value));
    }

    /**
     * 主题观感：泛光整体倍率 + 壳体外的溢出强度。
     *
     * <p>产品出厂是为黑底调的（1 / 1.8）。同一套加法光晕落在米白底上等于"加白"，
     * 量大了就是一圈灰雾，所以浅色主题由宿主压低，深色主题保持原值。
     */
    setThemeLook(look) {
      if (!look) return;
      this.bloomScale = look.bloomScale === undefined ? 1 : look.bloomScale;
      this.spillGain = look.spillGain === undefined ? 1.8 : look.spillGain;
    }

    resize(cssWidth, cssHeight, dpr) {
      const gl = this.gl;
      const width = Math.max(1, Math.round(cssWidth * dpr));
      const height = Math.max(1, Math.round(cssHeight * dpr));
      if (width === this.width && height === this.height && this.targets.scene) return;
      this.width = width;
      this.height = height;
      this.canvas.width = width;
      this.canvas.height = height;
      this.dpr = dpr;

      this._releaseTargets();
      this.targets.interior = new Target(gl, width, height);
      this.targets.scene = new Target(gl, width, height);
      this.targets.mask = new Target(gl, width, height);
      this.targets.blurA = new Target(gl, Math.max(1, width >> 1), Math.max(1, height >> 1));
      this.targets.blurB = new Target(gl, Math.max(1, width >> 1), Math.max(1, height >> 1));
      this.targets.bloomA = new Target(gl, Math.max(1, width >> 2), Math.max(1, height >> 2));
      this.targets.bloomB = new Target(gl, Math.max(1, width >> 2), Math.max(1, height >> 2));

      this.projection = S.projectionMatrix(width / height);
      // 世界单位 → 像素：projection[5] = 1/tan(fovY/2)，点精灵尺寸靠它换算。
      this.pixelScale = height * 0.5 * this.projection[5];
      this.maskTexel[0] = 1 / width;
      this.maskTexel[1] = 1 / height;
    }

    /**
     * 渲染一帧。
     *
     * @param dt 距上一帧的秒数（0 = 首帧 / 暂停，不推进动画）
     * @param fit {targetHeight, maxHalfWidth} 取景比例
     */
    render(dt, fit) {
      if (this.failure) return;
      const p = this.params;
      const step = Math.min(dt, S.MAX_STEP_SECONDS);

      // 外壳姿态与"内部时间"分别推进；内层自转由 innerSpin 独立决定 ——
      // 那是"里面另有一个小宇宙"的表达。
      if (step > 0) {
        this.heading += step * p.speed * 24;
        this.animTime += step * p.speed;
        this.innerAngle += step * p.innerSpin * (Math.PI / 180);
      }
      this.yawSpring.setTarget(p.yaw + this.heading);
      this.pitchSpring.setTarget(p.pitch);
      this.rollSpring.setTarget(p.roll);
      const yaw = this.yawSpring.update(dt);
      const pitch = this.pitchSpring.update(dt);
      const roll = this.rollSpring.update(dt);

      const matrices = S.buildMatrices(
        {
          yaw,
          pitch,
          roll,
          scale: p.scale,
          breathingScale: p.breathingScale,
          sizeScale: this.sizeScale,
          animTime: this.animTime,
        },
        this.projection,
        fit
      );
      this.model = matrices.model;
      this.viewModel = matrices.viewModel;
      this.mvp = matrices.mvp;
      this.localCamera = matrices.localCamera;
      this.appliedScale = matrices.appliedScale;

      this._updateEdges(p.edgeWidth);
      this._updateParticles(p.particleCount);

      this._passInterior(p);
      this._passBlur();
      this._passGlass(p);
      this._passBloom(p);
      this._passMask();
      this._passComposite(p);
    }

    // ─────────────────────────── 通道 ───────────────────────────

    _passInterior(p) {
      const gl = this.gl;
      const m = p.material;
      this.targets.interior.bind();
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      // 只画背壳：凸体的背面在屏幕空间互不重叠，因此不需要深度缓冲。
      gl.disable(gl.BLEND);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.FRONT);

      const pr = this.programs.interior.use();
      pr.m4('uMvp', this.mvp);
      pr.m4('uModel', this.model);
      pr.v3f('uCamera', 0, 0, S.CAMERA_DISTANCE);
      pr.v3('uLight', S.LIGHT);
      pr.v3('uBodyDeep', m.deep);
      pr.v3('uBodyLight', m.base);
      pr.v3('uGraze', m.bright);
      pr.f1('uBackGain', 1.0);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      this._drawMesh(pr);

      // 背面棱线：深度磨砂会盖住背壳细节，所以它必须随 frost 一起变淡，
      // 否则厚玻璃会读成"透明玻璃"。
      const edge = this.programs.edge.use();
      edge.m4('uMvp', this.mvp);
      edge.m4('uModel', this.model);
      edge.v3f('uCamera', 0, 0, S.CAMERA_DISTANCE);
      edge.v3('uColor', m.edgeBack);
      edge.f1('uStrength', p.edgeGlow * 0.55 * (1.0 - 0.92 * p.frost));
      edge.f1('uBackFade', 1.0);
      this._drawEdges(edge);

      gl.disable(gl.CULL_FACE);
      gl.disable(gl.BLEND);
    }

    _passBlur() {
      // 磨砂要够宽：模糊半径按立方体尺度可辨，否则透射看起来只是"有点糊的窗户"。
      // 四趟在各自源纹理的纹素上算，合起来等效全分辨率 ~40px 的 sigma。
      this._blur(this.targets.interior, this.targets.blurA, 1, 0, 16);
      this._blur(this.targets.blurA, this.targets.blurB, 0, 1, 8);
      this._blur(this.targets.blurB, this.targets.blurA, 1, 0, 4);
      this._blur(this.targets.blurA, this.targets.blurB, 0, 1, 2);
    }

    _passGlass(p) {
      const gl = this.gl;
      const m = p.material;
      this.targets.scene.bind();
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.disable(gl.BLEND);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);

      const pr = this.programs.glass.use();
      pr.m4('uMvp', this.mvp);
      pr.m4('uModel', this.model);
      pr.v3f('uCamera', 0, 0, S.CAMERA_DISTANCE);
      pr.v3('uLight', S.LIGHT);
      pr.v3('uLocalCamera', this.localCamera);
      pr.f2('uResolution', this.targets.scene.width, this.targets.scene.height);
      pr.f1('uIor', p.ior);
      pr.f1('uThickness', p.thickness);
      pr.f1('uRefraction', p.refraction);
      pr.f1('uDispersion', p.dispersion);
      pr.f1('uFrost', p.frost);
      pr.f1('uRim', p.rim);
      pr.f1('uSpecular', p.specular);
      pr.f1('uAbsorption', p.absorption);
      pr.f1('uTint', p.tint);
      pr.f1('uVibrancy', p.vibrancy);
      pr.v3('uMilk', m.milk);
      pr.v3('uBodyDeep', m.deep);
      pr.v3('uBodyLight', m.base);
      pr.v3('uBright', m.bright);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.targets.interior.tex);
      pr.i1('uSharp', 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.targets.blurB.tex);
      pr.i1('uBlur', 1);
      this._drawMesh(pr);
      gl.activeTexture(gl.TEXTURE0);

      // 自发光（核心 + 星尘）必须在玻璃之后加法叠加：进了透射链路会被吸收压平，
      // 白核永远出不来。这是 Demo 里踩了两次的坑。
      this._drawCore(p);
      this._drawParticles(p);

      // 正面棱线最后加法叠上：这是"水晶边缘"最锐利的一层。
      // 关剔除：每条棱只有一个 45° 倒角，按面剔除会让朝后的那半边棱整条消失。
      const edge = this.programs.edge.use();
      edge.m4('uMvp', this.mvp);
      edge.m4('uModel', this.model);
      edge.v3f('uCamera', 0, 0, S.CAMERA_DISTANCE);
      edge.v3('uColor', m.edgeFront);
      edge.f1('uStrength', p.edgeGlow * Math.max(0.15, this.energyScale));
      // 背向相机的倒角压到 35%：透过水晶能看见，但不与正面棱线抢。
      edge.f1('uBackFade', 0.35);
      gl.disable(gl.CULL_FACE);
      this._drawEdges(edge);

      gl.disable(gl.CULL_FACE);
      gl.disable(gl.BLEND);
    }

    _passBloom(p) {
      const gl = this.gl;
      this.targets.bloomA.bind();
      gl.disable(gl.BLEND);
      const pr = this.programs.bright.use();
      pr.i1('uTex', 0);
      pr.f1('uThreshold', p.bloomThreshold);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.targets.scene.tex);
      this._drawQuad(pr);

      this._blur(this.targets.bloomA, this.targets.bloomB, 1, 0, 4.5);
      this._blur(this.targets.bloomB, this.targets.bloomA, 0, 1, 4.5);
    }

    /** 轮廓覆盖率：给合成通道算 alpha，让页面背景从壳体之外透出来。 */
    _passMask() {
      const gl = this.gl;
      this.targets.mask.bind();
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.BLEND);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      const pr = this.programs.mask.use();
      pr.m4('uMvp', this.mvp);
      this._drawMeshMask(pr);
      gl.disable(gl.CULL_FACE);
    }

    _passComposite(p) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.BLEND);

      const pr = this.programs.composite.use();
      pr.i1('uScene', 0);
      pr.i1('uBloom', 1);
      pr.i1('uMask', 2);
      pr.f2('uMaskTexel', this.maskTexel[0], this.maskTexel[1]);
      pr.f1('uBloomStrength', Math.max(0, p.haloStrength * S.BLOOM_BASE * this.energyScale * this.bloomScale));
      pr.f1('uSpillGain', this.spillGain);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.targets.scene.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.targets.bloomA.tex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.targets.mask.tex);
      this._drawQuad(pr);
      gl.activeTexture(gl.TEXTURE0);
    }

    // ─────────────────────────── 绘制 ───────────────────────────

    _drawCore(p) {
      const gl = this.gl;
      const pr = this.programs.core.use();
      pr.m4('uViewModel', this.viewModel);
      pr.m4('uProj', this.projection);
      pr.f1('uSize', p.coreSize * this.appliedScale * 0.5);
      pr.v3('uCoreColor', p.material.core);
      pr.f1('uCoreStrength', p.glowStrength * S.CORE_BASE * this.energyScale);
      pr.f1('uTime', this.animTime);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      this._drawQuad(pr);
      gl.disable(gl.BLEND);
    }

    _drawParticles(p) {
      if (!this.particleBuffer || this.particleCount <= 0) return;
      const gl = this.gl;
      const pr = this.programs.particle.use();
      pr.m4('uMvp', this.mvp);
      pr.f1('uPixelScale', this.pixelScale);
      pr.f1('uTime', this.animTime);
      pr.f1('uInnerAngle', this.innerAngle);
      pr.f1('uCameraDepth', S.CAMERA_DISTANCE);
      pr.f1('uHalfExtent', 0.40 * this.appliedScale);
      pr.f1('uDepthFade', p.coreDepthFade);
      // 粒子尺寸是"世界单位"，模型整体放大后必须同步放大，否则星尘会越调越小。
      pr.f1('uSizeScale', p.particleSize * this.appliedScale);
      pr.f1('uBrightScale', p.sparkleStrength * this.energyScale);
      pr.f1('uTwinkle', p.twinkle);
      pr.v3('uParticleColor', p.material.particle);

      const position = pr.a('aPos');
      const extra = pr.a('aExtra');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffer);
      if (position >= 0) {
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 24, 0);
      }
      if (extra >= 0) {
        gl.enableVertexAttribArray(extra);
        gl.vertexAttribPointer(extra, 3, gl.FLOAT, false, 24, 12);
      }
      // 点图元不受面剔除影响，但这里显式关掉，不依赖驱动的隐式行为。
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, this.particleCount);
      if (position >= 0) gl.disableVertexAttribArray(position);
      if (extra >= 0) gl.disableVertexAttribArray(extra);
    }

    _drawMesh(program) {
      const gl = this.gl;
      const position = program.a('aPosition');
      const normal = program.a('aNormal');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meshPosition);
      if (position >= 0) {
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meshNormal);
      if (normal >= 0) {
        gl.enableVertexAttribArray(normal);
        gl.vertexAttribPointer(normal, 3, gl.FLOAT, false, 0, 0);
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.meshIndex);
      gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_SHORT, 0);
      if (position >= 0) gl.disableVertexAttribArray(position);
      if (normal >= 0) gl.disableVertexAttribArray(normal);
    }

    _drawMeshMask(program) {
      const gl = this.gl;
      const position = program.a('aPosition');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meshPosition);
      if (position >= 0) {
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.meshIndex);
      gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_SHORT, 0);
      if (position >= 0) gl.disableVertexAttribArray(position);
    }

    _drawEdges(program) {
      const gl = this.gl;
      if (!this.edgeVertexCount) return;
      const position = program.a('aPosition');
      const normal = program.a('aNormal');
      const across = program.a('aAcross');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuffers.position);
      if (position >= 0) {
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuffers.normal);
      if (normal >= 0) {
        gl.enableVertexAttribArray(normal);
        gl.vertexAttribPointer(normal, 3, gl.FLOAT, false, 0, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuffers.across);
      if (across >= 0) {
        gl.enableVertexAttribArray(across);
        gl.vertexAttribPointer(across, 1, gl.FLOAT, false, 0, 0);
      }
      gl.drawArrays(gl.TRIANGLES, 0, this.edgeVertexCount);
      if (position >= 0) gl.disableVertexAttribArray(position);
      if (normal >= 0) gl.disableVertexAttribArray(normal);
      if (across >= 0) gl.disableVertexAttribArray(across);
    }

    /**
     * 画全屏 / 公告板 quad。
     *
     * 必须显式关掉面剔除：内部通道为了画背壳开了 cullFace(FRONT)，
     * quad 的绕序正好会被当成正面剔掉，表现为"核心和粒子完全不显示"。
     */
    _drawQuad(program) {
      const gl = this.gl;
      gl.disable(gl.CULL_FACE);
      const position = program.a('aPos');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.quad);
      if (position >= 0) {
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      if (position >= 0) gl.disableVertexAttribArray(position);
    }

    _blur(source, destination, dx, dy, radius) {
      const gl = this.gl;
      destination.bind();
      gl.disable(gl.BLEND);
      const pr = this.programs.blur.use();
      pr.i1('uTex', 0);
      pr.f2('uTexel', (dx * radius) / source.width, (dy * radius) / source.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.tex);
      this._drawQuad(pr);
    }

    // ─────────────────────────── 资源 ───────────────────────────

    _updateEdges(width) {
      if (width === this.edgeWidth && this.edgeVertexCount) return;
      this.edgeWidth = width;
      const gl = this.gl;
      const edges = S.buildEdges(width);
      this.edgeVertexCount = edges.count;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuffers.position);
      gl.bufferData(gl.ARRAY_BUFFER, edges.positions, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuffers.normal);
      gl.bufferData(gl.ARRAY_BUFFER, edges.normals, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuffers.across);
      gl.bufferData(gl.ARRAY_BUFFER, edges.across, gl.DYNAMIC_DRAW);
    }

    _updateParticles(count) {
      const effective = Math.max(0, Math.min(4000, count | 0));
      if (effective === this.particleCount && this.particleBuffer) return;
      const gl = this.gl;
      this.particleCount = effective;
      if (effective === 0) {
        this.particleBuffer = null;
        return;
      }
      const data = S.buildParticles(effective).data;
      if (!this.particleBuffer) this.particleBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    }

    _releaseTargets() {
      const targets = this.targets;
      Object.keys(targets).forEach((key) => {
        if (targets[key]) targets[key].dispose();
        targets[key] = null;
      });
    }

    dispose() {
      this._releaseTargets();
      Object.keys(this.programs).forEach((key) => {
        if (this.programs[key]) this.programs[key].dispose();
      });
      this.programs = {};
      const gl = this.gl;
      Object.keys(this.buffers).forEach((key) => gl.deleteBuffer(this.buffers[key]));
      this.buffers = {};
      if (this.edgeBuffers) {
        Object.keys(this.edgeBuffers).forEach((key) => gl.deleteBuffer(this.edgeBuffers[key]));
        this.edgeBuffers = null;
      }
      if (this.particleBuffer) gl.deleteBuffer(this.particleBuffer);
      this.particleBuffer = null;
    }
  }

  global.SimoRenderer = Renderer;
})(window);

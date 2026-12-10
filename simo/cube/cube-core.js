/*
 * Simo 立方体 · 数据层
 *
 * 移植自 cube-ui/src/main/java/com/simo/audio/ui/cube/：
 *   CubePalette / CubeMaterial / Cuboid / CubeEdgeMesh / CubeParticles / CubeSpring。
 *
 * 这里的常量与 Java 侧是**同源契约**：调参数先改 Java，再回灌本文件；
 * 两边各调各的，页面看到的就不再是产品里的那颗水晶了。
 *
 * 只依赖 canvas / WebGL，不碰 DOM 布局（布局在 cube-stage.js）。
 */
(function (global) {
  'use strict';

  // ══ 取景与光照（CubeRenderer 的常量）══
  const CAMERA_DISTANCE = 2.2;          // 短焦 + 近距离 = 参考图那种明显透视
  const PROJECTION_NEAR = 0.5;
  const PROJECTION_FAR = 30;
  const FRUSTUM_HALF = 0.425 / (0.40 * CAMERA_DISTANCE);
  const LIGHT = [-2.0, 2.4, 3.0];

  // ══ 能量基准（CubeParams）══
  const REFERENCE_SCALE = 0.85;         // 取景归一化以它为 1.0
  const CORE_BASE = 1.35;               // 核心强度 = glowStrength × 它
  const BLOOM_BASE = 0.55;              // 泛光强度 = haloStrength × 它
  const BREATH_AMPLITUDE = 0.015;       // ±1.5%，归一化之后叠加

  // ══ 玻璃材质：五个状态共用一套（CubePalette 从不改这些）══
  const GLASS = {
    ior: 1.52,          // 钠钙玻璃
    thickness: 0.70,    // 板厚，驱动 Snell 位移量
    refraction: 1.0,
    dispersion: 0.80,   // 紫边
    frost: 0.85,        // 磨砂占比：越高越像厚乳白水晶
    absorption: 0.90,
    tint: 0.40,
    vibrancy: 1.15,     // 只作用于透射体
    rim: 1.0,
    specular: 1.0,
  };

  // ══ 五个视觉状态（CubePalette.forState 逐项照抄）══
  // IDLE 即 PrismalCrystalActivity 出厂值；其余按「休眠 < 待机 < 聆听 < 播报 < 思考」的能量阶梯。
  // 调色板 4 组 RGB：deep / base / bright / core。
  const STATES = {
    IDLE: {
      glowStrength: 1.00, haloStrength: 1.00, sparkleStrength: 1.00,
      coreSize: 0.32, bloomThreshold: 0.60,
      edgeWidth: 0.020, edgeGlow: 0.85,
      particleCount: 700, particleSize: 1.00, innerSpin: 9, twinkle: 1.00, coreDepthFade: 0.45,
      speed: 1.00, scale: 0.85, pitch: 22, yaw: 34, roll: -10, breathingScale: 1.0,
      palette: [
        0.05, 0.010, 0.17,
        0.17, 0.055, 0.46,
        0.42, 0.220, 0.95,
        0.92, 0.760, 1.00,
      ],
    },
    LISTENING: {
      glowStrength: 1.25, haloStrength: 1.00, sparkleStrength: 1.15,
      coreSize: 0.30, bloomThreshold: 0.55,
      edgeWidth: 0.020, edgeGlow: 1.00,
      particleCount: 850, particleSize: 1.00, innerSpin: 12, twinkle: 1.00, coreDepthFade: 0.45,
      speed: 0.90, scale: 0.85, pitch: 22, yaw: 34, roll: -10, breathingScale: 1.0,
      palette: [
        0.06, 0.05, 0.24,
        0.20, 0.18, 0.62,
        0.44, 0.42, 1.00,
        0.66, 0.78, 1.00,
      ],
    },
    THINKING: {
      glowStrength: 1.60, haloStrength: 1.30, sparkleStrength: 1.30,
      coreSize: 0.34, bloomThreshold: 0.60,
      edgeWidth: 0.020, edgeGlow: 1.20,
      particleCount: 1000, particleSize: 1.05, innerSpin: 30, twinkle: 1.00, coreDepthFade: 0.40,
      speed: 1.40, scale: 0.85, pitch: 22, yaw: 34, roll: -10, breathingScale: 1.0,
      palette: [
        0.20, 0.14, 0.38,
        0.48, 0.38, 0.82,
        0.80, 0.72, 1.00,
        0.97, 0.94, 1.00,
      ],
    },
    REPLYING: {
      glowStrength: 1.40, haloStrength: 1.60, sparkleStrength: 1.10,
      coreSize: 0.32, bloomThreshold: 0.58,
      edgeWidth: 0.020, edgeGlow: 1.10,
      particleCount: 900, particleSize: 1.00, innerSpin: 8, twinkle: 1.00, coreDepthFade: 0.45,
      speed: 1.00, scale: 0.85, pitch: 22, yaw: 34, roll: -10, breathingScale: 1.0,
      palette: [
        0.18, 0.04, 0.24,
        0.55, 0.14, 0.62,
        0.90, 0.35, 0.98,
        1.00, 0.60, 1.00,
      ],
    },
    ERROR: {
      glowStrength: 1.30, haloStrength: 0.90, sparkleStrength: 0.90,
      coreSize: 0.32, bloomThreshold: 0.55,
      edgeWidth: 0.020, edgeGlow: 0.95,
      particleCount: 600, particleSize: 0.95, innerSpin: 3, twinkle: 0.60, coreDepthFade: 0.50,
      speed: 0.50, scale: 0.85, pitch: 22, yaw: 34, roll: -10, breathingScale: 1.0,
      palette: [
        0.16, 0.02, 0.03,
        0.50, 0.05, 0.09,
        1.00, 0.16, 0.20,
        1.00, 0.38, 0.38,
      ],
    },
  };

  const RAD = Math.PI / 180;

  // ════════════════════════════════════════════════════════════════
  // 材质：从 4 个锚点色推导 8 个槽（CubeMaterial）
  // 一个状态只维护 4 个颜色，否则改一处忘一处。
  // ════════════════════════════════════════════════════════════════
  function clamp01(v) {
    if (!isFinite(v)) return 0;
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  function mixWhite(c, t) {
    return [c[0] + (1 - c[0]) * t, c[1] + (1 - c[1]) * t, c[2] + (1 - c[2]) * t];
  }

  function deriveMaterial(palette) {
    const deep = [palette[0], palette[1], palette[2]];
    const base = [palette[3], palette[4], palette[5]];
    const bright = [palette[6], palette[7], palette[8]];
    const core = [palette[9], palette[10], palette[11]];
    const milk = mixWhite(bright, 0.45).map((v) => clamp01(v * 0.85));
    return {
      deep: deep.map(clamp01),
      base: base.map(clamp01),
      bright: bright.map(clamp01),
      core: core.map(clamp01),
      milk: milk,
      // 光子比本体更白（去饱和），这是参考图的实测结论，不是审美偏好。
      particle: mixWhite(bright, 0.50).map(clamp01),
      // 背面棱线 = 本色（透过厚玻璃后还会被吸收压暗一次，不能再提前压）。
      edgeBack: base.map(clamp01),
      // 正面棱线 = 亮部推到近白，这是"水晶边缘"的辨识点。
      edgeFront: mixWhite(bright, 0.75).map(clamp01),
    };
  }

  /** 取某状态的完整参数（每次新对象，调用方可安全改）。 */
  function params(stateName) {
    const state = STATES[stateName] || STATES.IDLE;
    return Object.assign({}, GLASS, state, {
      material: deriveMaterial(state.palette),
    });
  }

  // ════════════════════════════════════════════════════════════════
  // 几何：Cube + 棱线倒角条带
  // ════════════════════════════════════════════════════════════════
  const CORNERS = [
    -0.5, -0.5, 0.5, 0.5, -0.5, 0.5,
    0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
    -0.5, -0.5, -0.5, 0.5, -0.5, -0.5,
    0.5, 0.5, -0.5, -0.5, 0.5, -0.5,
  ];
  const FACES = [
    [0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7],
    [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0],
  ];
  const FACE_NORMALS = [
    [0, 0, 1], [0, 0, -1], [-1, 0, 0],
    [1, 0, 0], [0, 1, 0], [0, -1, 0],
  ];

  /** 立方体网格：每面 4 顶点独立法线（硬边），36 个索引。 */
  function buildMesh() {
    const positions = new Float32Array(72);
    const normals = new Float32Array(72);
    const indices = new Uint16Array(36);
    const order = [0, 1, 2, 2, 3, 0];
    for (let face = 0; face < 6; face++) {
      for (let corner = 0; corner < 4; corner++) {
        const offset = (face * 4 + corner) * 3;
        const source = FACES[face][corner] * 3;
        positions[offset] = CORNERS[source];
        positions[offset + 1] = CORNERS[source + 1];
        positions[offset + 2] = CORNERS[source + 2];
        normals[offset] = FACE_NORMALS[face][0];
        normals[offset + 1] = FACE_NORMALS[face][1];
        normals[offset + 2] = FACE_NORMALS[face][2];
      }
      for (let i = 0; i < 6; i++) {
        indices[face * 6 + i] = face * 4 + order[i];
      }
    }
    return {positions, normals, indices, indexCount: 36};
  }

  // 棱线灯带：12 条棱 × 2 三角形 + 8 个角片 = 96 顶点。
  // 不用"贴在面上的窄条"：轮廓棱处那张条带正好侧对镜头，会退化成 1px 发丝。
  const EDGE_VERTEX_COUNT = 12 * 6 + 8 * 3;
  const EDGE_MAX_WIDTH = 0.06;

  function buildEdges(requestedWidth) {
    const w = Math.max(0, Math.min(EDGE_MAX_WIDTH, isFinite(requestedWidth) ? requestedWidth : 0));
    const positions = new Float32Array(EDGE_VERTEX_COUNT * 3);
    const normals = new Float32Array(EDGE_VERTEX_COUNT * 3);
    const across = new Float32Array(EDGE_VERTEX_COUNT);
    let cursor = 0;

    function put(x, y, z, nx, ny, nz, a) {
      positions[cursor * 3] = x;
      positions[cursor * 3 + 1] = y;
      positions[cursor * 3 + 2] = z;
      normals[cursor * 3] = nx;
      normals[cursor * 3 + 1] = ny;
      normals[cursor * 3 + 2] = nz;
      across[cursor] = a;
      cursor++;
    }

    // 每条物理棱被两个面共享：先按端点对归并，避免同一个倒角画两遍。
    const edgeFaces = new Map();
    for (let face = 0; face < 6; face++) {
      for (let edge = 0; edge < 4; edge++) {
        const a = FACES[face][edge];
        const b = FACES[face][(edge + 1) % 4];
        const key = Math.min(a, b) * 16 + Math.max(a, b);
        const slot = edgeFaces.get(key);
        if (slot) slot[1] = face;
        else edgeFaces.set(key, [face, -1, a, b]);
      }
    }

    edgeFaces.forEach((slot) => {
      if (slot[1] < 0) return;
      const n1 = FACE_NORMALS[slot[0]];
      const n2 = FACE_NORMALS[slot[1]];
      const ax = CORNERS[slot[2] * 3], ay = CORNERS[slot[2] * 3 + 1], az = CORNERS[slot[2] * 3 + 2];
      const bx = CORNERS[slot[3] * 3], by = CORNERS[slot[3] * 3 + 1], bz = CORNERS[slot[3] * 3 + 2];
      // 面 1 侧轨线沿 -n2 内缩，面 2 侧沿 -n1 内缩（两面互相垂直）。
      const r1 = [ax - n2[0] * w, ay - n2[1] * w, az - n2[2] * w];
      const r2 = [ax - n1[0] * w, ay - n1[1] * w, az - n1[2] * w];
      const r3 = [bx - n2[0] * w, by - n2[1] * w, bz - n2[2] * w];
      const r4 = [bx - n1[0] * w, by - n1[1] * w, bz - n1[2] * w];

      let nx = n1[0] + n2[0], ny = n1[1] + n2[1], nz = n1[2] + n2[2];
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-6) { nx /= len; ny /= len; nz /= len; }

      // 绕序必须让几何法线朝外（= n1 + n2），否则背面剔除会吃掉半个倒角。
      const e1 = [r2[0] - r1[0], r2[1] - r1[1], r2[2] - r1[2]];
      const e2 = [r4[0] - r2[0], r4[1] - r2[1], r4[2] - r2[2]];
      const cx = e1[1] * e2[2] - e1[2] * e2[1];
      const cy = e1[2] * e2[0] - e1[0] * e2[2];
      const cz = e1[0] * e2[1] - e1[1] * e2[0];
      const flip = cx * (n1[0] + n2[0]) + cy * (n1[1] + n2[1]) + cz * (n1[2] + n2[2]) < 0;

      if (!flip) {
        put(r1[0], r1[1], r1[2], nx, ny, nz, 0);
        put(r2[0], r2[1], r2[2], nx, ny, nz, 1);
        put(r4[0], r4[1], r4[2], nx, ny, nz, 1);
        put(r1[0], r1[1], r1[2], nx, ny, nz, 0);
        put(r4[0], r4[1], r4[2], nx, ny, nz, 1);
        put(r3[0], r3[1], r3[2], nx, ny, nz, 0);
      } else {
        put(r2[0], r2[1], r2[2], nx, ny, nz, 1);
        put(r1[0], r1[1], r1[2], nx, ny, nz, 0);
        put(r3[0], r3[1], r3[2], nx, ny, nz, 0);
        put(r2[0], r2[1], r2[2], nx, ny, nz, 1);
        put(r3[0], r3[1], r3[2], nx, ny, nz, 0);
        put(r4[0], r4[1], r4[2], nx, ny, nz, 1);
      }
    });

    // 角片：三条倒角在顶点处各内缩 w，会留下一个三角空洞，不补就是明显的缺口。
    for (let corner = 0; corner < 8; corner++) {
      const px = CORNERS[corner * 3], py = CORNERS[corner * 3 + 1], pz = CORNERS[corner * 3 + 2];
      const picked = [];
      for (let f = 0; f < 6 && picked.length < 3; f++) {
        const normal = FACE_NORMALS[f];
        for (let axis = 0; axis < 3; axis++) {
          if (Math.abs(normal[axis]) < 1e-6) continue;
          const coordinate = axis === 0 ? px : axis === 1 ? py : pz;
          if (Math.sign(normal[axis]) !== Math.sign(coordinate)) break;
          picked.push(normal);
          break;
        }
      }
      if (picked.length < 3) continue;
      const n1 = picked[0], n2 = picked[1], n3 = picked[2];
      const a = [px - n1[0] * w, py - n1[1] * w, pz - n1[2] * w];
      const b = [px - n2[0] * w, py - n2[1] * w, pz - n2[2] * w];
      const c = [px - n3[0] * w, py - n3[1] * w, pz - n3[2] * w];
      let nx = n1[0] + n2[0] + n3[0];
      let ny = n1[1] + n2[1] + n3[1];
      let nz = n1[2] + n2[2] + n3[2];
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-6) { nx /= len; ny /= len; nz /= len; }
      const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const e2 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
      const cx = e1[1] * e2[2] - e1[2] * e2[1];
      const cy = e1[2] * e2[0] - e1[0] * e2[2];
      const cz = e1[0] * e2[1] - e1[1] * e2[0];
      const flip = cx * nx + cy * ny + cz * nz < 0;
      if (!flip) {
        put(a[0], a[1], a[2], nx, ny, nz, 0.5);
        put(b[0], b[1], b[2], nx, ny, nz, 0.5);
        put(c[0], c[1], c[2], nx, ny, nz, 0.5);
      } else {
        put(b[0], b[1], b[2], nx, ny, nz, 0.5);
        put(a[0], a[1], a[2], nx, ny, nz, 0.5);
        put(c[0], c[1], c[2], nx, ny, nz, 0.5);
      }
    }

    return {positions, normals, across, count: cursor, width: w};
  }

  // ════════════════════════════════════════════════════════════════
  // 星尘：模型空间点精灵
  //
  // 三条硬约束：①必须住模型空间（否则没有视差，人眼立刻判定"这是贴纸"）；
  // ②分布对绕 Y 自转形状不变（用压扁圆盘，绕 Y 严格不变形）；
  // ③两档尺寸/亮度（尘埃与光子并存，泛光才抓得住亮点）。
  // ════════════════════════════════════════════════════════════════
  const PARTICLE_SEED = 20251103;
  const DISC_RADIUS = 0.44;
  const DISC_HALF = 0.135;
  const STAR_RATIO = 0.30;
  const MASK48 = (1n << 48n) - 1n;
  const MULT48 = 0x5deece66dn;

  /** java.util.Random 的 48 位 LCG：同一颗种子必须得到同一片星空。 */
  function JavaRandom(seed) {
    this.seed = (BigInt(seed) ^ MULT48) & MASK48;
  }
  JavaRandom.prototype.next = function (bits) {
    this.seed = (this.seed * MULT48 + 0xbn) & MASK48;
    return Number(this.seed >> BigInt(48 - bits));
  };
  JavaRandom.prototype.nextFloat = function () {
    return this.next(24) / (1 << 24);
  };
  JavaRandom.prototype.nextDouble = function () {
    const high = this.next(26);
    const low = this.next(27);
    return (high * 134217728 + low) / 9007199254740992;
  };

  function buildParticles(count) {
    const n = Math.max(0, Math.min(4000, count | 0));
    const data = new Float32Array(n * 6);
    if (n === 0) return {data, count: 0};
    const random = new JavaRandom(PARTICLE_SEED);
    for (let i = 0; i < n; i++) {
      // 三个种群，避免看起来像均匀噪点：内盘密、亮环显眼、外圈稀疏。
      const kind = random.nextFloat();
      let radius;
      if (kind < 0.40) {
        radius = DISC_RADIUS * 0.34 * Math.sqrt(random.nextDouble());
      } else if (kind < 0.78) {
        radius = 0.255 + 0.105 * random.nextDouble();
      } else {
        radius = 0.10 + 0.34 * Math.sqrt(random.nextDouble());
      }
      // 半径参与角度：形成轻微螺旋，读起来像"在绕行的物质"而不是随机撒点。
      const angle = 2 * Math.PI * random.nextDouble() + radius * 5;
      const x = radius * Math.cos(angle);
      const z = radius * Math.sin(angle);
      // 三角分布：中面最密，向两侧变薄；再按半径外扩，让边缘比核心更"蓬"。
      const y = (random.nextDouble() + random.nextDouble() + random.nextDouble() - 1.5) / 1.5;
      const flare = 0.55 + 0.75 * (radius / DISC_RADIUS);
      const py = y * DISC_HALF * flare + 0.012 * Math.sin(angle * 2.0);

      const star = random.nextFloat() < STAR_RATIO;
      const size = star
        ? 0.012 + random.nextFloat() * 0.010
        : 0.005 + random.nextFloat() * 0.005;
      const brightness = star
        ? 1.10 + random.nextFloat() * 0.50
        : 0.55 + random.nextFloat() * 0.25;
      const phase = random.nextFloat();

      const offset = i * 6;
      data[offset] = x;
      data[offset + 1] = py;
      data[offset + 2] = z;
      data[offset + 3] = size;
      data[offset + 4] = phase;
      data[offset + 5] = brightness;
    }
    return {data, count: n};
  }

  // ════════════════════════════════════════════════════════════════
  // 矩阵（列主序，与 Android Matrix / uniformMatrix4fv 一致）
  // ════════════════════════════════════════════════════════════════
  function mul(a, b) {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          a[r] * b[c * 4] +
          a[4 + r] * b[c * 4 + 1] +
          a[8 + r] * b[c * 4 + 2] +
          a[12 + r] * b[c * 4 + 3];
      }
    }
    return out;
  }

  function rotX(deg) {
    const c = Math.cos(deg * RAD), s = Math.sin(deg * RAD);
    return new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
  }
  function rotY(deg) {
    const c = Math.cos(deg * RAD), s = Math.sin(deg * RAD);
    return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]);
  }
  function rotZ(deg) {
    const c = Math.cos(deg * RAD), s = Math.sin(deg * RAD);
    return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  }

  /** 与 CubeRenderer 同序：model = Rz(roll) · Rx(pitch) · Ry(yaw)。 */
  function rotationMatrix(yaw, pitch, roll) {
    return mul(mul(rotZ(roll), rotX(pitch)), rotY(yaw));
  }

  function frustum(left, right, bottom, top, near, far) {
    const out = new Float32Array(16);
    out[0] = (2 * near) / (right - left);
    out[5] = (2 * near) / (top - bottom);
    out[8] = (right + left) / (right - left);
    out[9] = (top + bottom) / (top - bottom);
    out[10] = -(far + near) / (far - near);
    out[11] = -1;
    out[14] = (-2 * far * near) / (far - near);
    return out;
  }

  /** 与 onSurfaceChanged 同口径：宽视口横向撑开，窄视口纵向撑开。 */
  function projectionMatrix(aspect) {
    const halfX = aspect >= 1 ? FRUSTUM_HALF * aspect : FRUSTUM_HALF;
    const halfY = aspect >= 1 ? FRUSTUM_HALF : FRUSTUM_HALF / aspect;
    return frustum(-halfX, halfX, -halfY, halfY, PROJECTION_NEAR, PROJECTION_FAR);
  }

  /**
   * 反算"让投影包围盒半高恒为 targetHeight"的世界缩放。
   *
   * 固定缩放不行：立方体投影尺寸随视角变化（面朝相机最小、角朝相机可达 √3 倍）。
   * 透视下缩放与投影不是线性关系（缩放会改变深度），所以迭代收敛。
   */
  function fitWorldScale(rot, proj, targetHeight, maxHalfWidth) {
    let k = 1;
    for (let iteration = 0; iteration < 4; iteration++) {
      let maxX = 0, maxY = 0;
      for (let i = 0; i < 8; i++) {
        const lx = i & 1 ? 0.5 : -0.5;
        const ly = i & 2 ? 0.5 : -0.5;
        const lz = i & 4 ? 0.5 : -0.5;
        const rx = rot[0] * lx + rot[4] * ly + rot[8] * lz;
        const ry = rot[1] * lx + rot[5] * ly + rot[9] * lz;
        const rz = rot[2] * lx + rot[6] * ly + rot[10] * lz;
        const vx = rx * k, vy = ry * k, vz = rz * k - CAMERA_DISTANCE;
        const cw = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
        if (cw <= 0.01) continue;
        const cx = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
        const cy = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
        maxX = Math.max(maxX, Math.abs(cx / cw));
        maxY = Math.max(maxY, Math.abs(cy / cw));
      }
      if (maxX < 1e-4 || maxY < 1e-4) break;
      const need = Math.min(targetHeight / maxY, maxHalfWidth / maxX);
      if (Math.abs(need - 1) < 0.002) break;
      k *= need;
    }
    return k;
  }

  /**
   * 一帧的全部矩阵。
   *
   * @param pose {yaw,pitch,roll,scale,breathingScale,sizeScale,animTime}
   * @param proj 投影矩阵
   * @param fit  {targetHeight, maxHalfWidth} —— 取景比例是"显示选择"，由调用方给
   */
  function buildMatrices(pose, proj, fit) {
    const rot = rotationMatrix(pose.yaw, pose.pitch, pose.roll);
    const fitted = fitWorldScale(rot, proj, fit.targetHeight, fit.maxHalfWidth);
    const breathing = 1 + BREATH_AMPLITUDE * Math.sin(pose.animTime * 1.1);
    const s = fitted * (pose.scale / REFERENCE_SCALE) * pose.breathingScale
      * pose.sizeScale * breathing;

    const model = new Float32Array(rot);
    const scaleIndices = [0, 1, 2, 4, 5, 6, 8, 9, 10];
    for (let i = 0; i < scaleIndices.length; i++) model[scaleIndices[i]] *= s;

    // view = T(0,0,-d)：相机在 +z 看向原点，view 只有平移。
    const viewModel = new Float32Array(model);
    viewModel[14] -= CAMERA_DISTANCE;

    // localCamera = M⁻¹·camera = (1/s)·Rᵀ·(0,0,d)
    const local = [
      (rot[2] * CAMERA_DISTANCE) / s,
      (rot[6] * CAMERA_DISTANCE) / s,
      (rot[10] * CAMERA_DISTANCE) / s,
    ];
    return {
      model,
      viewModel,
      mvp: mul(proj, viewModel),
      localCamera: local,
      appliedScale: s,
    };
  }

  // ════════════════════════════════════════════════════════════════
  // 弹簧：F = -k(x - target) - d·v，d = 2ζ√k
  // 姿态切换要有惯性；线性补间看着像被机械臂摆过去。
  // ════════════════════════════════════════════════════════════════
  const MAX_STEP_SECONDS = 0.048;

  function Spring(stiffness, dampingRatio, initial) {
    this.stiffness = Math.max(0.01, stiffness);
    this.damping = 2 * dampingRatio * Math.sqrt(this.stiffness);
    this.value = initial;
    this.velocity = 0;
    this.target = initial;
  }
  Spring.prototype.setTarget = function (next) {
    this.target = next;
  };
  Spring.prototype.update = function (dt) {
    if (dt <= 0) return this.value;
    const step = Math.min(dt, MAX_STEP_SECONDS);
    const force = -this.stiffness * (this.value - this.target) - this.damping * this.velocity;
    this.velocity += force * step;
    this.value += this.velocity * step;
    return this.value;
  };

  global.SimoCube = {
    CAMERA_DISTANCE, PROJECTION_NEAR, PROJECTION_FAR, FRUSTUM_HALF, LIGHT,
    REFERENCE_SCALE, CORE_BASE, BLOOM_BASE, BREATH_AMPLITUDE, MAX_STEP_SECONDS,
    STATES,
    params,
    buildMesh,
    buildEdges,
    buildParticles,
    projectionMatrix,
    buildMatrices,
    Spring,
  };
})(window);

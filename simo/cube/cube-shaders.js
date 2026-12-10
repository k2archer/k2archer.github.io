/*
 * Simo 立方体 · 着色器（GLSL ES 1.00 / WebGL1）
 *
 * 逐行移植自 cube-ui/src/main/java/com/simo/audio/ui/cube/CubeShaders.java。
 * 相对原版只有一处删减：去掉 uDebug 的三个分支（法线/厚度/粒子诊断视图）——
 * 营销页没有调参面板，debugMode 恒为"合成"，删掉不改变任何输出。
 *
 * 四条不能改坏的物理约定（拆开就不好看，且原因不直观）：
 *   ① 自发光不进透射链路：核心与星尘在玻璃之后做加法。进了乘法链路会被吸收压成暗紫；
 *   ② 磨砂保留细节：模糊把某像素压暗时，用锐利版本还原（自发光与高光是定向的）；
 *   ③ vibrancy 只作用于透射体，不碰白核、棱线、高光，否则它们会被染成彩色；
 *   ④ 闪烁围绕 1.0 调制，不围绕 0.55，否则整体亮度先被砍掉一半。
 */
(function (global) {
  'use strict';

  const PRECISION = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

  const QUAD_VERTEX = `
attribute vec2 aPos;
varying vec2 vUv;
void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

  /** 9 抽样可分离高斯：两趟（横、竖）就够，比真正的 2D 核便宜一个数量级。 */
  const BLUR_FRAGMENT = PRECISION + `
uniform sampler2D uTex;
uniform vec2 uTexel;
varying vec2 vUv;
void main(){
  vec3 c = texture2D(uTex, vUv).rgb * 0.2270270;
  c += (texture2D(uTex, vUv + uTexel * 1.3846154).rgb + texture2D(uTex, vUv - uTexel * 1.3846154).rgb) * 0.3162162;
  c += (texture2D(uTex, vUv + uTexel * 3.2307692).rgb + texture2D(uTex, vUv - uTexel * 3.2307692).rgb) * 0.0702703;
  gl_FragColor = vec4(c, 1.0);
}`;

  /** 亮度提取：低于阈值的像素不起晕，保证只有核心/光子/高光会发光。 */
  const BRIGHT_FRAGMENT = PRECISION + `
uniform sampler2D uTex;
uniform float uThreshold;
varying vec2 vUv;
void main(){
  vec3 c = texture2D(uTex, vUv).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float k = smoothstep(uThreshold, min(uThreshold + 0.32, 0.995), l);
  gl_FragColor = vec4(c * k, 1.0);
}`;

  /**
   * 合成：scene + bloom。
   *
   * 比原版多两件事，都是为了嵌进深色页面而不是铺满全屏：
   *   · uMask 是立方体轮廓的覆盖率（单独一趟纯写入），用它给 alpha，壳体才"实"；
   *   · 泛光溢出到壳体外的部分用自身亮度当 alpha，光晕才能落在页面背景上而不套一个黑方块。
   * 输出是**预乘 alpha**（canvas 用 premultipliedAlpha:true）。
   */
  const COMPOSITE_FRAGMENT = PRECISION + `
uniform sampler2D uScene, uBloom, uMask;
uniform vec2 uMaskTexel;
uniform float uBloomStrength, uSpillGain;
varying vec2 vUv;
void main(){
  vec3 bloom = texture2D(uBloom, vUv).rgb * uBloomStrength;
  vec3 c = clamp(texture2D(uScene, vUv).rgb + bloom, 0.0, 1.0);
  float mask = 0.25 * (
      texture2D(uMask, vUv + vec2(uMaskTexel.x, 0.0)).r
    + texture2D(uMask, vUv - vec2(uMaskTexel.x, 0.0)).r
    + texture2D(uMask, vUv + vec2(0.0, uMaskTexel.y)).r
    + texture2D(uMask, vUv - vec2(0.0, uMaskTexel.y)).r);
  // 壳体之外只让泛光带一点 alpha；倍数由主题给（深底可浓、浅底要淡，否则一圈脏雾）。
  float spill = clamp(max(bloom.r, max(bloom.g, bloom.b)) * uSpillGain, 0.0, 1.0);
  float a = clamp(max(mask, spill), 0.0, 1.0);
  gl_FragColor = vec4(c * a, a);
}`;

  /** 轮廓覆盖率：只写 1，其余靠 clear 归零。 */
  const MASK_VERTEX = `
uniform mat4 uMvp;
attribute vec3 aPosition;
void main(){ gl_Position = uMvp * vec4(aPosition, 1.0); }
`;
  const MASK_FRAGMENT = `
precision mediump float;
void main(){ gl_FragColor = vec4(1.0); }
`;

  // ─────────────────────────────── 网格 ───────────────────────────────

  const MESH_VERTEX = `
uniform mat4 uMvp, uModel;
attribute vec3 aPosition, aNormal;
varying vec3 vWorld, vNormal, vLocal;
void main(){
  vLocal = aPosition;
  vec4 w = uModel * vec4(aPosition, 1.0);
  vWorld = w.xyz;
  vNormal = normalize((uModel * vec4(aNormal, 0.0)).xyz);
  gl_Position = uMvp * vec4(aPosition, 1.0);
}`;

  /** 背壳。故意画得很"素"：染色与吸收由玻璃通道负责，这里再算一遍会双重衰减。 */
  const INTERIOR_FRAGMENT = PRECISION + `
uniform vec3 uCamera, uLight, uBodyDeep, uBodyLight, uGraze;
uniform float uBackGain;
varying vec3 vWorld, vNormal, vLocal;
void main(){
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamera - vWorld);
  vec3 L = normalize(uLight - vWorld);
  vec3 S = -N;
  float ndl = max(dot(S, L), 0.0);
  float graze = pow(1.0 - abs(dot(N, V)), 2.0);
  float hemi = S.y * 0.5 + 0.5;
  vec3 base = mix(uBodyDeep, uBodyLight, hemi);
  base *= 0.40 + 0.70 * ndl;
  base += uGraze * graze * 0.55;
  gl_FragColor = vec4(base * uBackGain, 0.95);
}`;

  // ─────────────────────────────── 棱线条带 ───────────────────────────────

  const EDGE_VERTEX = `
uniform mat4 uMvp, uModel;
attribute vec3 aPosition, aNormal;
attribute float aAcross;
varying vec3 vWorld, vNormal;
varying float vAcross;
void main(){
  vWorld = (uModel * vec4(aPosition, 1.0)).xyz;
  vNormal = normalize((uModel * vec4(aNormal, 0.0)).xyz);
  vAcross = aAcross;
  gl_Position = uMvp * vec4(aPosition, 1.0);
}`;

  const EDGE_FRAGMENT = PRECISION + `
uniform vec3 uColor, uCamera;
uniform float uStrength, uBackFade;
varying vec3 vWorld, vNormal;
varying float vAcross;
void main(){
  // 倒角条带的剖面：across 在 0/1 两侧收口、中间最亮。
  // 用抛物线而不是"从棱向面内线性衰减"：后者只在最外侧一条像素上有亮度，
  // 在 240px 的立方体上就是一根发丝；抛物线才有"灯带"的实体感。
  // 0.62 是按面积补偿：倒角是实心条带，用旧窄条的强度会整条打成纯白。
  float t = abs(vAcross * 2.0 - 1.0);
  float profile = (1.0 - t * t) * 0.62;
  // 背向相机的倒角不剔除、只压暗：单倒角几何下若按面剔除，
  // 朝后的那半边棱会整条消失（表现为"棱线断断续续"）。
  float face = dot(normalize(vNormal), normalize(uCamera - vWorld));
  profile *= face < 0.0 ? uBackFade : 1.0;
  gl_FragColor = vec4(uColor * uStrength * profile, 1.0);
}`;

  // ─────────────────────────────── 能量核心 ───────────────────────────────

  /** 面向相机的公告板；quad 取 2.5 倍尺寸，让散射光落在立方体内切球以内。 */
  const CORE_VERTEX = `
uniform mat4 uViewModel, uProj;
uniform float uSize;
attribute vec2 aPos;
varying vec2 vUv;
void main(){
  vec4 center = uViewModel * vec4(0.0, 0.0, 0.0, 1.0);
  vec4 p = center + vec4(aPos * uSize * 2.5, 0.0, 0.0);
  vUv = aPos;
  gl_Position = uProj * p;
}`;

  /**
   * 散射核心：紧凑的白核 + 各向同性光晕 + 16 条长短不一的柔和光柱。
   * 光柱的角度、宽度、长度、亮度都由 hash 抖动，所以是"不规则"而不是"星形"；
   * 一半光束故意只活到立方体的六分之一——细长辐条会读成镜头炫光，
   * 只有"宽而低对比"才像光在磨砂体里扩散。
   */
  const CORE_FRAGMENT = PRECISION + `
uniform vec3 uCoreColor;
uniform float uCoreStrength, uTime;
varying vec2 vUv;
float hash(float n){ return fract(sin(n * 127.1) * 43758.5453); }
void main(){
  float r = length(vUv);
  float a = atan(vUv.y, vUv.x);
  float window = 1.0 - smoothstep(0.86, 0.995, r);
  float seedGlow = exp(-r * r * 160.0) * 1.05;
  float halo = exp(-r * 4.2) * 0.14 + exp(-r * 2.2) * 0.07;
  float rays = 0.0;
  for (int i = 0; i < 16; i++) {
    float fi = float(i);
    float ang = fi * 0.39269908 + hash(fi + 1.7) * 0.42 + uTime * 0.03;
    float da = abs(mod(a - ang + 3.14159265, 6.2831853) - 3.14159265);
    float w = (0.075 + 0.065 * hash(fi + 5.3)) * (0.85 + 0.7 * r);
    float len = hash(fi + 3.1) < 0.55 ? (0.06 + 0.10 * hash(fi + 2.3)) : (0.18 + 0.24 * hash(fi + 4.1));
    float beam = exp(-(da * da) / (w * w)) + 0.30 * exp(-(da * da) / (w * w * 6.0));
    rays += beam * exp(-r / len) * (0.20 + 0.45 * hash(fi + 9.7));
  }
  float cross = pow(max(cos(a * 2.0 + 0.6), 0.0), 18.0);
  rays += cross * exp(-r * 2.2) * 0.22;
  vec3 col = uCoreColor * (seedGlow + halo + rays * 1.10) * window;
  gl_FragColor = vec4(col * uCoreStrength, 1.0);
}`;

  // ─────────────────────────────── 星尘 ───────────────────────────────

  const PARTICLE_VERTEX = `
uniform mat4 uMvp;
uniform float uPixelScale, uTime, uInnerAngle, uCameraDepth, uHalfExtent,
              uDepthFade, uSizeScale, uBrightScale, uTwinkle;
attribute vec3 aPos, aExtra; // aExtra = (size, phase, brightness)
varying float vBright;
void main(){
  float c = cos(uInnerAngle), s = sin(uInnerAngle);
  vec3 p = vec3(c * aPos.x - s * aPos.z, aPos.y, s * aPos.x + c * aPos.z);
  vec4 clip = uMvp * vec4(p, 1.0);
  gl_Position = clip;
  float tw = 1.0 + uTwinkle * 0.45 * sin(uTime * 2.1 + aExtra.y * 6.2831);
  float nz = clamp((clip.w - uCameraDepth) / max(uHalfExtent, 0.0001) * 0.5 + 0.5, 0.0, 1.0);
  float dz = mix(1.0, 1.0 - uDepthFade, nz);
  float sizePx = uPixelScale * aExtra.x * uSizeScale / max(clip.w, 0.001);
  float sub = clamp(sizePx / 1.5, 0.0, 1.0);
  vBright = aExtra.z * uBrightScale * tw * dz * sub;
  gl_PointSize = clamp(sizePx, 1.0, 24.0);
}`;

  const PARTICLE_FRAGMENT = PRECISION + `
uniform vec3 uParticleColor;
varying float vBright;
void main(){
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d) * 2.0;
  float a = 1.0 - smoothstep(0.0, 1.0, r);
  a *= a;
  vec3 col = mix(uParticleColor, vec3(1.0, 0.96, 1.0), smoothstep(0.35, 1.0, vBright));
  col *= vec3(0.88, 0.84, 1.0);
  gl_FragColor = vec4(col * a * clamp(vBright, 0.0, 2.0), 1.0);
}`;

  // ─────────────────────────────── 前表面（玻璃） ───────────────────────────────

  /** 玻璃体内部路径长度：把模型空间视线与单位盒子求交，返回穿行距离。 */
  const BOX_LENGTH = `
float boxLength(vec3 o, vec3 d){
  float lo = -10000.0, hi = 10000.0;
  for (int i = 0; i < 3; i++) {
    if (abs(d[i]) < 1e-5) {
      if (abs(o[i]) > 0.5) return 0.0;
    } else {
      float a = (-0.5 - o[i]) / d[i], b = (0.5 - o[i]) / d[i];
      lo = max(lo, min(a, b));
      hi = min(hi, max(a, b));
    }
  }
  return max(0.0, hi - max(lo, 0.0));
}
`;

  /**
   * 前表面：Snell 双界面折射采样内部纹理 + 全部表面项。
   * 采样 uv 用 gl_FragCoord —— 与渲染内部通道时同一套屏幕坐标，
   * 所以 FBO 不需要翻转（两趟都是 GL 的左下原点）。
   */
  const GLASS_FRAGMENT = PRECISION + `
uniform vec3 uCamera, uLight, uLocalCamera;
uniform vec2 uResolution;
uniform sampler2D uSharp, uBlur;
uniform float uIor, uThickness, uRefraction, uDispersion, uFrost, uRim, uSpecular,
              uAbsorption, uTint, uVibrancy;
uniform vec3 uMilk, uBodyDeep, uBodyLight, uBright;
varying vec3 vWorld, vNormal, vLocal;
${BOX_LENGTH}
void main(){
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamera - vWorld);
  vec3 L = normalize(uLight - vWorld);
  float cosV = clamp(dot(N, V), 0.0, 1.0);
  float len = boxLength(uLocalCamera, normalize(vLocal - uLocalCamera));
  float thick = clamp(len / 1.732, 0.0, 1.0);
  vec3 entry = refract(-V, N, 1.0 / uIor);
  vec3 exitDir = refract(entry, -N, uIor);
  if (dot(exitDir, exitDir) < 0.01) exitDir = entry;
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec2 offset = exitDir.xy * (uThickness * uRefraction) * 0.085;
  vec2 push = normalize(exitDir.xy + vec2(1e-4)) * uDispersion * 0.011 * (0.30 + 0.70 * thick);
  vec3 frosted;
  frosted.r = texture2D(uBlur, uv + offset + push).r;
  frosted.g = texture2D(uBlur, uv + offset).g;
  frosted.b = texture2D(uBlur, uv + offset - push).b;
  vec3 sharp = texture2D(uSharp, uv + offset).rgb;
  float frostAmt = clamp(uFrost * (0.60 + 0.40 * thick), 0.0, 1.0);
  vec3 inner = mix(sharp, frosted, frostAmt);
  // 模糊压暗了的像素用锐利版本还原：自发光与镜面高光是定向的，不该被散射抹掉。
  float sharpLum = dot(sharp, vec3(0.2126, 0.7152, 0.0722));
  float blurLum = dot(frosted, vec3(0.2126, 0.7152, 0.0722));
  float detail = clamp((sharpLum - blurLum) * 5.0, 0.0, 1.0) * smoothstep(0.52, 0.80, sharpLum);
  inner = mix(inner, sharp, detail);
  vec3 transmit = exp(-vec3(1.05, 1.65, 0.32) * uAbsorption * len);
  vec3 body = inner * mix(vec3(1.0), transmit, uTint);
  float path = clamp(len / 1.55, 0.0, 1.0);
  inner = mix(inner, vec3(blurLum) * vec3(1.05, 0.90, 1.20), frostAmt * 0.30);
  body += uMilk * (0.12 + 0.55 * frostAmt) * path;
  body += uMilk * blurLum * (0.95 * frostAmt);
  body += uMilk * 0.14 * frostAmt * (0.35 + 0.65 * (N.y * 0.5 + 0.5));
  // vibrancy 只推透射体的饱和度，白核/棱线/高光保持中性。
  float vibLum = dot(body, vec3(0.2126, 0.7152, 0.0722));
  body = clamp(mix(vec3(vibLum), body, uVibrancy), 0.0, 1.0);
  float f0 = pow((1.0 - uIor) / (1.0 + uIor), 2.0);
  float F = f0 + (1.0 - f0) * pow(1.0 - cosV, 5.0);
  float ndl = max(dot(N, L), 0.0);
  float hemi = N.y * 0.5 + 0.5;
  vec3 ambient = mix(uBodyDeep * 0.55, uBodyLight * 0.62, hemi);
  vec3 L2 = normalize(vec3(-L.x * 0.62 + 0.41, -L.y * 0.62 + 0.33, 0.74));
  vec3 H1 = normalize(L + V);
  vec3 H2 = normalize(L2 + V);
  float s1 = pow(max(dot(N, H1), 0.0), 36.0);
  float s2 = pow(max(dot(N, H2), 0.0), 18.0) * 0.42;
  vec3 specular = vec3(0.99, 0.99, 1.0) * (s1 + s2) * uSpecular;
  float rim = pow(1.0 - cosV, 3.2) * uRim;
  vec3 rimColor = mix(uBright, vec3(1.0, 0.95, 1.0), clamp(rim, 0.0, 1.0)) * rim;
  float caustic = pow(max(dot(normalize(vec3(N.xy, 0.45)), L), 0.0), 6.0) * 0.10;
  vec3 color = body * (0.62 + 0.45 * ndl) * (1.0 - F * 0.55)
    + ambient * (0.18 + 0.28 * (1.0 - ndl))
    + specular + rimColor + vec3(1.0, 0.96, 0.90) * caustic;
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;

  global.SimoShaders = {
    QUAD_VERTEX,
    BLUR_FRAGMENT,
    BRIGHT_FRAGMENT,
    COMPOSITE_FRAGMENT,
    MASK_VERTEX,
    MASK_FRAGMENT,
    MESH_VERTEX,
    INTERIOR_FRAGMENT,
    EDGE_VERTEX,
    EDGE_FRAGMENT,
    CORE_VERTEX,
    CORE_FRAGMENT,
    PARTICLE_VERTEX,
    PARTICLE_FRAGMENT,
    GLASS_FRAGMENT,
  };
})(window);

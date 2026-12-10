/*
 * Simo 立方体 · 启动层
 *
 * 只做四件事，渲染本身全在 cube-renderer.js：
 *   ① 拿到 #cube-canvas 并交给渲染器；失败就保持 CSS 方块（渐进增强，不留空白）；
 *   ② 尺寸：CSS 像素 × DPR（封顶 1.5，营销页不值得为 2.0 掉帧）；
 *   ③ 节奏：30fps 上限、离屏 / 切后台时停；
 *   ④ 对外只暴露 setState —— 文案与按钮仍由 index.html 管，渲染层不抢 UI 所有权。
 */
(function (global) {
  'use strict';

  // 取景比例：产品里是"投影高恒为视口 40%"（为了把字幕钉在立方体上方），
  // 营销页没有那个字幕，stage 也不是正方形，所以这一项是显示选择而非移植常量。
  //
  // 0.54 是实测选的：归一化的是"max|y_ndc|"，而透视下投影包围盒本身不对称
  // （俯仰让顶面缩短），所以 0.40 的标称值落在 147px 左右的轮廓上，比原来的
  // CSS 方块（168px）还小。0.54 时全转角轮廓 163–176px，且 320–1120px 宽的
  // stage 下都不裁切。
  const FIT = {targetHeight: 0.54, maxHalfWidth: 0.46};
  const TARGET_FPS = 30;
  const MAX_DPR = 1.5;
  /**
   * 减弱动态时自转乘以这个系数（24°/s → 8.4°/s）。
   *
   * 这里不做"冻结"：首选 `prefers-reduced-motion` 的用户要的是"少动"，
   * 不是"首屏摆一块静物"——完全冻结过一次，结果是在关掉 Windows「动画效果」
   * 的机器上，立方体一动不动，看上去像坏了。降到 1/3 速仍然看得清"它在转"，
   * 又不至于在余光里持续抢注意力。
   */
  const REDUCED_SPEED = 0.35;

  const reduceMotion = !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const THEME = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  /**
   * 立方体在两套底色上的读法不一样，差三个系数：
   *
   *   bloomScale  泛光整体倍率。加法光晕落在米白底上等于"加白"，不压就是一圈灰雾，
   *               深底 1.0、浅底压到 0.55。
   *   spillGain   壳体之外的溢出 alpha。深底靠它把光洒到画布外，浅底那个紫边会显脏，
   *               1.8 → 0.9。
   *   energyBias  深色水晶落在纸底上会显得闷，核心/棱线/星尘整体抬 6%。
   *
   * 深色主题逐项等于改造前的值，所以 ?theme=dark 与旧观感一致。
   */
  const LOOK = THEME === 'dark'
    ? {bloomScale: 1, spillGain: 1.8, energyBias: 1}
    : {bloomScale: 0.55, spillGain: 0.9, energyBias: 1.06};

  let renderer = null;
  let canvas = null;
  let stage = null;
  let running = false;
  let frameId = 0;
  let lastRender = 0;
  let visible = true;
  let currentState = 'IDLE';

  function pixelRatio() {
    return Math.min(global.devicePixelRatio || 1, MAX_DPR);
  }

  function resize() {
    if (!renderer || !stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    renderer.resize(rect.width, rect.height, pixelRatio());
    // 暂停期间改尺寸也要重画一帧，否则会看到上一次分辨率的残像。
    if (!running) renderOnce();
  }

  function renderOnce() {
    if (!renderer) return;
    renderer.render(0, FIT);
  }

  function frame(now) {
    if (!running) return;
    const dt = lastRender ? (now - lastRender) / 1000 : 0;
    if (dt > 0 && dt * 1000 < 1000 / TARGET_FPS - 1) {
      frameId = global.requestAnimationFrame(frame);
      return;
    }
    lastRender = now;

    // 页面没有 VAD。聆听态用慢正弦代替"随说话起伏"，幅度压到 10%：
    // 只为了让它看起来在听，不为了让亮度乱跳。
    if (currentState === 'LISTENING') {
      renderer.setEnergyScale(LOOK.energyBias * (1 + 0.10 * Math.sin(now / 1000 * 1.7)));
    } else {
      renderer.setEnergyScale(LOOK.energyBias);
    }

    renderer.render(Math.min(dt, 0.1), FIT);
    frameId = global.requestAnimationFrame(frame);
  }

  function start() {
    if (running || !renderer || !visible) return;
    running = true;
    lastRender = 0;
    frameId = global.requestAnimationFrame(frame);
  }

  function stop() {
    if (!running) return;
    running = false;
    global.cancelAnimationFrame(frameId);
    frameId = 0;
  }

  /** 切换视觉状态。未知名字回落 IDLE（与产品侧一致：宁可暗，不可乱）。 */
  function setState(name) {
    currentState = global.SimoCube.STATES[name] ? name : 'IDLE';
    if (!renderer) return;
    const params = global.SimoCube.params(currentState);
    // 减弱动态只降速，不冻结——理由见 REDUCED_SPEED。
    if (reduceMotion) params.speed *= REDUCED_SPEED;
    renderer.setParams(params);
    if (!running) renderOnce();
  }

  function boot() {
    stage = document.getElementById('stage');
    canvas = document.getElementById('cube-canvas');
    if (!stage || !canvas) return;

    try {
      renderer = new global.SimoRenderer(canvas);
    } catch (error) {
      // 没有 WebGL，或着色器编译失败：保持 CSS 方块，不动用户的页面。
      renderer = null;
      if (global.console && console.warn) console.warn('[cube] 回退到 CSS 版本：', error.message);
      return;
    }

    const rect = stage.getBoundingClientRect();
    renderer.resize(rect.width || 320, rect.height || 380, pixelRatio());
    renderer.setThemeLook(LOOK);
    setState('IDLE');
    stage.classList.add('webgl');

    if ('ResizeObserver' in global) {
      new ResizeObserver(() => resize()).observe(stage);
    } else {
      global.addEventListener('resize', resize);
    }

    if ('IntersectionObserver' in global) {
      new IntersectionObserver((entries) => {
        visible = entries[0].isIntersecting;
        if (visible) start();
        else stop();
      }, {threshold: 0.05}).observe(stage);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
      else start();
    });

    canvas.addEventListener('webglcontextlost', (event) => {
      // 上下文丢失不可恢复地重画：直接退回 CSS 方块，比留一块黑屏体面。
      event.preventDefault();
      stop();
      stage.classList.remove('webgl');
      renderer = null;
    });

    start();
  }

  global.SimoCubeStage = {
    setState,
    dispose: function () {
      stop();
      if (renderer) renderer.dispose();
      renderer = null;
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);

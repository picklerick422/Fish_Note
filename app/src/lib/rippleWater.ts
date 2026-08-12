/**
 * 真实液体水波引擎 —— 分析式波包渲染（参考 CanvasUI Ripple：github.com/DavidHDev/canvas-ui）。
 *
 * 不维护高度场：对每个活跃涟漪在片元着色器里累加「高斯包络限定的正弦波列」解析梯度，
 * 波前匀速外扩，多涟漪天然叠加（CanvasUI 同款）——这是并行的底层基础：所有涟漪共用一个
 * 全屏水面 canvas，同一个 shader 里 grad = Σ 各涟漪波包，同一时刻多个涟漪波纹叠加可见。
 *
 * 渲染层用波包梯度做全屏折射——采样新旧两主题页面位图，波峰经过处所有组件内容被真扭曲，
 * 叠加 RGB 通道错位色散、波峰 glint 亮斑、波谷 shade 暗影。
 *
 * 主题揭示：mixT 用「未折射」的像素距离计算，取所有涟漪揭示圆的最大值（任一涟漪扫过即
 * 揭示为新主题），随各波前匀速外扩、单调不回退；折射偏移只作用于内容采样。最终主题 =
 * 调用方最后一次点击的目标（共享位图的 themeNew）。
 *
 * 涟漪生命周期：addRipple 加入、内部每帧推进 age，age 超过（总时长 + 余波）视为播完——
 * 从渲染中移除（amp=0）并回调调用方。涟漪全部播完时渲染循环自动停止，等待调用方收尾。
 *
 * 水面 canvas 全屏不透明（调用方挂在最高 z 层）。位图就绪前调用方用 DOM 圆盘占位，涟漪
 * 加入后由本引擎渲染揭示，调用方在 onFrame 里摘除占位。
 */

/**
 * 全部可调参数集中一处，便于真机（ArkWeb）现场调参。
 * 参考 CanvasUI DEFAULTS 映射到「全屏 2s」场景：波速约为 CanvasUI 的 5 倍，故波距拉大、
 * 折射量下调防高速糊/串色。
 */
export const RIPPLE_PARAMS = {
  /** 动画总时长 ms（主题揭示 + 波包主段） */
  RIPPLE_DURATION: 2000,
  /** 波前出屏后的余波收尾 ms：避免边缘波纹在收尾瞬间「pop」 */
  SETTLE_MS: 200,
  /** 波高增益（对应 CanvasUI amplitude 0.5，全屏揭示需更强存在感；0.7 实测偏弱，提到 1.0） */
  AMPLITUDE: 1.0,
  /** 波距（CSS px，对应 wavelength 80 → 波速×5 拉大到可辨） */
  WAVELENGTH: 160,
  /** 包络内环数（对应 rings 2） */
  RINGS: 2,
  /** 指数衰减（对应 decay 1 → 略低，2s 跨全屏保证远端仍有波） */
  DECAY: 0.7,
  /** 折射量（CSS px，对应 refraction 100 → 下调防高速糊） */
  REFRACT: 50,
  /** RGB 错位色散 0..1（对应 dispersion 0.5） */
  DISPERSION: 0.5,
  /** 波峰亮斑 / 波谷暗影强度（对应 shine 0.5；提到 0.7 让波峰高光更可辨） */
  SHINE: 0.7,
  /** 主题揭示过渡带（CSS px，高速扫过时加宽隐藏接缝） */
  MIX_BAND: 32,
  /** 并发涟漪上限（对应 CAP：同时存在的水波数） */
  MAX_RIPPLES: 8,
  /** 外部揭示（标准圆盘半径）的液体摆动：角度瓣数 */
  REVEAL_FREQ: 7,
  /** 摆动相位旋转速度 rad/s（随涟漪 age 转动，水线像在旋转扩散） */
  REVEAL_SPIN: 12,
  /** 摆动随 age 指数衰减（水花落地后自然衰减到平稳圆） */
  REVEAL_DECAY: 1.1,
  /** 摆动幅度（波距的倍数；0 = 关闭摆动，退化为干净圆盘） */
  REVEAL_AMP: 0.12,
} as const

/** 动画总时长 ms（主题揭示 + 波包主段） */
export const RIPPLE_DURATION = RIPPLE_PARAMS.RIPPLE_DURATION

const VS = `
attribute vec2 aPos;
varying vec2 vUv;
void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`

/**
 * 分析式波包渲染（GLSL ES 1.00，单 pass，多涟漪）。
 * 坐标：位图以 UNPACK_FLIP_Y 上传，vUv 直接是 y-up 的屏幕 UV（frag = vUv * uResolution
 * 为 y-up 像素坐标），涟漪 x,y 同为 y-up 像素——无需手动翻转。
 * 涟漪槽 amp<=0 视为空（continue 跳过），循环边界为常量（可静态展开，规避 ES 1.00
 * 「循环不可展开」校验风险），无需 uCount。
 */
const FS_RENDER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUv;

uniform sampler2D uBgNew;   // 孔内新主题位图（= 最终目标主题）
uniform sampler2D uBgOld;   // 孔外旧主题位图（= live 初始主题）
uniform vec2  uResolution;  // 画布位图像素
uniform float uMixBand;     // 揭示过渡带（位图像素）
uniform float uSpeed;       // 波前速度（位图像素/秒）
uniform float uWavelength;  // 波距（位图像素）
uniform float uWidth;       // 高斯包络宽（位图像素）
uniform float uDecay;       // 指数衰减
uniform float uRefraction;  // 折射量（位图像素）
uniform float uDispersion;  // RGB 错位色散 0..1
uniform float uShine;       // 波峰亮 / 波谷暗
uniform vec4  uRipples[8];  // 涟漪槽：x,y（位图像素）、age（秒）、amp（<=0 为空）
uniform float uAllRevealed; // 任一涟漪播完即全场揭示（其波前已覆盖全屏）：1=锁定新主题，防并行时先播完的涟漪区域闪回旧主题
// 外部揭示（增强档：揭示边界由标准圆盘动画驱动，涟漪只负责折射）：
uniform float uHasContent;   // <0.5 = 无位图：只输出透明水波高光/暗影（CanvasUI Ripple 降级分支）
uniform float uRevealActive; // >0.5 = 使用外部圆盘揭示
uniform vec2  uRevealCenter; // 圆盘中心（位图像素，y-up）
uniform float uRevealR;      // 圆盘当前半径（位图像素）
uniform float uRevealAge;    // 圆盘 age（秒，驱动液体摆动相位与衰减）
uniform float uRevealFreq;
uniform float uRevealSpin;
uniform float uRevealDecay;
uniform float uRevealAmp;

// 合成画面：在采样点 p 处按揭示进度混合新旧主题
vec3 comp(vec2 p, float mixT){
  vec2 c = clamp(p, vec2(0.0005), vec2(0.9995));
  return mix(texture2D(uBgNew, c).rgb, texture2D(uBgOld, c).rgb, mixT);
}

void main(){
  vec2 frag = vUv * uResolution;

  // ── 分析式波包：累加所有活跃涟漪的包络×正弦波列解析梯度 ──
  vec2 grad = vec2(0.0);
  // mixT = 旧主题权重（1=未揭示显示旧主题，0=已揭示显示新主题）。
  // 外部揭示激活时忽略 uAllRevealed（揭示完全由外部圆盘驱动）。
  float mixT = mix(1.0 - uAllRevealed, 1.0, uRevealActive);
  float k  = 6.28318530718 / max(uWavelength, 1.0);
  float w  = max(uWidth, 1.0);
  float w2 = w * w;
  for (int i = 0; i < 8; i++){
    vec4 rp = uRipples[i];
    // 空槽跳过。用 if 包裹而非 continue：个别 ES 1.00 实现（部分 ArkWeb/移动 GPU）
    // 对含 continue 的循环校验更严，规避编译失败导致整档降级为纯 DOM 圆盘
    if (rp.w > 0.001){
      vec2 dv = frag - rp.xy;
      float r = length(dv);
      float front = uSpeed * rp.z;              // 波前已行距离
      float s = r - front;                       // 距波前（正=未到，负=已过）
      float env = exp(-s * s / w2) * exp(-uDecay * rp.z) * rp.w;
      env *= smoothstep(0.0, 0.08, rp.z);        // 出生淡入，避免点击瞬间突兀
      env *= inversesqrt(1.0 + front / max(uWavelength, 1.0) * 0.2); // 波前扩散衰减
      if (env >= 0.0015){
        // 高斯包络 × 正弦波列的解析导数（包络边缘不产生假梯度）
        float dh = (k * cos(s * k) - 2.0 * s / w2 * sin(s * k)) * env;
        grad += dv / max(r, 1.0) * dh * uWavelength * 0.16;
      }
      // 主题揭示：非外部模式才由波前揭示（旧权重取 min = 揭示并集）。
      // 外部模式由下方「外部圆盘 + 液体摆动」统一驱动，涟漪只贡献折射。
      if (uRevealActive < 0.5){
        mixT = min(mixT, smoothstep(front - uMixBand, front + uMixBand, r));
      }
    }
  }

  // 外部揭示：以标准圆盘半径为中心，叠加随角度摆动、随 age 衰减的液体水线，
  // 取代干净圆孔边界（多涟漪时取 min 保持并集、整体单调外扩不回退）
  if (uRevealActive > 0.5){
    vec2 dvr = frag - uRevealCenter;
    float rr = length(dvr);
    float ang = atan(dvr.y, dvr.x);
    float wob = sin(ang * uRevealFreq + uRevealAge * uRevealSpin)
              * exp(-uRevealAge * uRevealDecay) * uRevealAmp;
    float revealR = uRevealR + wob * uWavelength;
    mixT = min(mixT, smoothstep(revealR - uMixBand, revealR + uMixBand, rr));
  }

  // 波峰 glint 亮斑 / 波谷 shade 暗影（固定方向投影）
  float g = dot(grad, vec2(-0.55, -0.8));
  float glint = pow(clamp(g * 2.2, 0.0, 1.0), 2.0) * uShine;
  float shade = pow(clamp(-g * 1.6, 0.0, 1.0), 2.0) * uShine * 0.3;

  // 无位图（增强档位图未就绪/失败）：只输出透明的水波高光/暗影（CanvasUI Ripple 降级分支），
  // 下层 live DOM 与标准圆盘透过显示，水波依然可见，不依赖截图时机
  if (uHasContent < 0.5){
    float a = clamp(glint * 0.9 + shade * 0.5, 0.0, 0.85);
    gl_FragColor = vec4(vec3(glint * 0.9), a);
    return;
  }

  // ── 折射：作用在合成画面上（RGB 通道错位 = 色散）──
  vec2 offs = grad * uRefraction / uResolution;
  vec3 col;
  if (uDispersion > 0.001){
    float d = uDispersion * 0.35;
    col.r = comp(vUv + offs * (1.0 + d), mixT).r;
    col.g = comp(vUv + offs,             mixT).g;
    col.b = comp(vUv + offs * (1.0 - d), mixT).b;
  } else {
    col = comp(vUv + offs, mixT);
  }
  col += glint;       // 波峰亮
  col *= 1.0 - shade; // 波谷暗
  gl_FragColor = vec4(col, 1.0);
}`

export interface RippleWaterOptions {
  /** 全屏水面 canvas（调用方已挂到最高 z 层） */
  canvas: HTMLCanvasElement
  /** 新主题位图（最终目标）；同色切换与 themeOld 传同一张 */
  themeNew: HTMLCanvasElement | null
  /** 旧主题位图（live 初始主题） */
  themeOld: HTMLCanvasElement | null
  viewW: number
  viewH: number
  /** 统一全屏最大半径（视口对角线），所有涟漪揭示/波纹扩散到它 */
  maxR: number
  /** 每帧渲染后回调：调用方可摘除已加入涟漪的 DOM 占位圆盘 */
  onFrame?: () => void
  /** 每帧渲染前读取外部揭示（标准圆盘动画驱动的圆盘半径，CSS px / 秒）。
      返回 null = 关闭外部揭示，走默认波前揭示。增强档覆盖层用它让「圆盘揭示」与
      「涟漪折射」在同一个水面里完成。 */
  getReveal?: () => { x: number; y: number; r: number; age: number } | null
  /** 是否已有可采样的位图。false = 只渲染透明水波高光/暗影（位图就绪前的降级，水波仍可见）。
      就绪后调用 setHasContent(true) + setThemes 升级为真折射。默认 true。 */
  hasContent?: boolean
}

export interface RippleWaterHandle {
  /** 加入一个涟漪（age 秒，初始进度用于位图就绪接续）。返回槽位（-1 = 已满丢弃） */
  addRipple: (x: number, y: number, ageSec: number, cb?: () => void) => number
  /** 强制移除一个涟漪（并发超限丢弃 / 卸载），不触发完成回调 */
  removeRipple: (slot: number) => void
  /** 更换新旧主题位图（连点反向时目标主题变化；位图尺寸变化时画布自动跟随） */
  setThemes: (themeNew: HTMLCanvasElement | null, themeOld: HTMLCanvasElement | null) => void
  /** 切换位图折射开关：false = 只渲染透明水波高光（位图就绪前），true = 真折射 */
  setHasContent: (b: boolean) => void
  /** 提前销毁：取消渲染循环，停止所有涟漪 */
  finish: () => void
}

interface GLProgram {
  p: WebGLProgram
  u: Record<string, WebGLUniformLocation | null>
}

export function createRippleWater(opts: RippleWaterOptions): RippleWaterHandle | null {
  const { canvas } = opts
  // alpha:true：append 水面到「首帧绘制」之间 canvas 透明、露出下层 DOM 占位，无黑帧
  const gl =
    (canvas.getContext('webgl', { alpha: true, antialias: false, depth: false, stencil: false }) as WebGLRenderingContext | null) ||
    (canvas.getContext('experimental-webgl', { alpha: true, antialias: false }) as WebGLRenderingContext | null)
  if (!gl) return null

  const compile = (type: number, src: string, name: string): WebGLShader => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(`着色器编译失败 [${name}]：${gl.getShaderInfoLog(s)}`)
    }
    return s
  }
  const makeProgram = (fsSrc: string, name: string): GLProgram => {
    const p = gl.createProgram()!
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VS, name + '.vs'))
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc, name + '.fs'))
    gl.bindAttribLocation(p, 0, 'aPos')
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(`着色器链接失败 [${name}]：${gl.getProgramInfoLog(p)}`)
    }
    const u: Record<string, WebGLUniformLocation | null> = {}
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i)!
      // 数组 uniform 的 active name 形如 uRipples[0]：key 去下标、location 用原名（[0] 位置整数组上传）
      u[info.name.replace('[0]', '')] = gl.getUniformLocation(p, info.name)
    }
    return { p, u }
  }

  let renderProg: GLProgram
  try {
    renderProg = makeProgram(FS_RENDER, 'render')
  } catch {
    return null
  }

  // 全屏三角形
  const vbo = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

  // 位图纹理（渲染分辨率 = 位图分辨率，1:1 采样；位图低分辨率自带液态模糊）
  const refCanvas = opts.themeNew ?? opts.themeOld
  if (!refCanvas) return null
  canvas.width = refCanvas.width
  canvas.height = refCanvas.height
  // WebGL 不会在 canvas 尺寸变化后自动重置 viewport（规范明确由应用负责）：上下文创建时
  // canvas 还是默认的 300×150，这里把位图尺寸赋上去之后若不手动设置，渲染只落在左下角
  // 300×150 区域，其余像素保持透明——水面 canvas 看起来「完全不可见」
  gl.viewport(0, 0, canvas.width, canvas.height)
  const scale = canvas.width / opts.viewW
  const uploadTex = (tex: WebGLTexture, src: HTMLCanvasElement | null): void => {
    gl.bindTexture(gl.TEXTURE_2D, tex)
    if (src) {
      // canvas 2D 的 y 轴向下，WebGL 纹理 v=0 在底部：翻转后位图才不上下颠倒
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]))
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }
  const texNew = gl.createTexture()!
  const texOld = gl.createTexture()!
  uploadTex(texNew, opts.themeNew)
  uploadTex(texOld, opts.themeOld)

  // ── 波纹与揭示的公共时间轴 ──
  const { RIPPLE_DURATION: dur, SETTLE_MS, AMPLITUDE, WAVELENGTH, RINGS, DECAY, REFRACT, DISPERSION, SHINE, MIX_BAND, MAX_RIPPLES, REVEAL_FREQ, REVEAL_SPIN, REVEAL_DECAY, REVEAL_AMP } = RIPPLE_PARAMS
  const durSec = dur / 1000
  const settleSec = SETTLE_MS / 1000
  // y-up 位图像素坐标（视口 CSS 坐标换算：x 同向，y 翻转）
  const maxRPx = opts.maxR * scale
  const uSpeed = maxRPx / durSec // 波速 = 揭示速度（所有涟漪统一）
  const centerYFlip = opts.viewH * scale

  const rippleData = new Float32Array(MAX_RIPPLES * 4)
  const rippleStart = new Float32Array(MAX_RIPPLES) // 涟漪出生时间戳（performance.now）
  const rippleCbs: ((() => void) | null)[] = new Array(MAX_RIPPLES).fill(null)
  /** 任一涟漪播完即全场揭示完成（其波前已扫过全屏）：锁定 mixT=0，防止并行时先播完的
      涟漪被移出渲染后、其揭示区域在其他涟漪存活期间闪回旧主题 */
  let allRevealed = false

  /** 外部揭示状态（每帧渲染前由 getReveal 刷新，位图像素 + 秒） */
  const reveal = { active: 0, x: 0, y: 0, r: 0, age: 0 }
  /** 是否渲染位图折射；false 时走透明水波高光降级（位图就绪前仍可见水波） */
  let hasContent = opts.hasContent ?? true

  let raf = 0
  let running = false
  let finished = false

  const render = (): void => {
    gl.useProgram(renderProg.p)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texNew)
    gl.uniform1i(renderProg.u.uBgNew, 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, texOld)
    gl.uniform1i(renderProg.u.uBgOld, 1)
    gl.uniform2f(renderProg.u.uResolution, canvas.width, canvas.height)
    gl.uniform1f(renderProg.u.uMixBand, MIX_BAND * scale)
    gl.uniform1f(renderProg.u.uSpeed, uSpeed)
    gl.uniform1f(renderProg.u.uWavelength, WAVELENGTH * scale)
    gl.uniform1f(renderProg.u.uWidth, WAVELENGTH * RINGS * 0.5 * scale)
    gl.uniform1f(renderProg.u.uDecay, DECAY)
    gl.uniform1f(renderProg.u.uRefraction, REFRACT * scale)
    gl.uniform1f(renderProg.u.uDispersion, DISPERSION)
    gl.uniform1f(renderProg.u.uShine, SHINE)
    gl.uniform1f(renderProg.u.uAllRevealed, allRevealed ? 1 : 0)
    gl.uniform4fv(renderProg.u.uRipples, rippleData)
    gl.uniform1f(renderProg.u.uHasContent, hasContent ? 1 : 0)
    gl.uniform1f(renderProg.u.uRevealActive, reveal.active)
    gl.uniform2f(renderProg.u.uRevealCenter, reveal.x, reveal.y)
    gl.uniform1f(renderProg.u.uRevealR, reveal.r)
    gl.uniform1f(renderProg.u.uRevealAge, reveal.age)
    gl.uniform1f(renderProg.u.uRevealFreq, REVEAL_FREQ)
    gl.uniform1f(renderProg.u.uRevealSpin, REVEAL_SPIN)
    gl.uniform1f(renderProg.u.uRevealDecay, REVEAL_DECAY)
    gl.uniform1f(renderProg.u.uRevealAmp, REVEAL_AMP)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const finishNow = () => {
    if (finished) return
    finished = true
    cancelAnimationFrame(raf)
    running = false
  }

  const loop = (now: number) => {
    if (finished) return
    // 外部揭示：渲染前刷新圆盘状态（CSS px → y-up 位图像素）
    const g = opts.getReveal?.()
    if (g) {
      reveal.active = 1
      reveal.x = g.x * scale
      reveal.y = centerYFlip - g.y * scale
      reveal.r = g.r * scale
      reveal.age = g.age
    } else {
      reveal.active = 0
    }
    let alive = 0
    const doneCbs: (() => void)[] = []
    for (let i = 0; i < MAX_RIPPLES; i++) {
      if (rippleData[i * 4 + 3] <= 0) continue
      const age = (now - rippleStart[i]) / 1000
      rippleData[i * 4 + 2] = age
      if (age >= durSec + settleSec) {
        // 播完：从波纹渲染中移除（amp=0），锁定全场已揭示，通知调用方（覆盖层收尾判定）
        rippleData[i * 4 + 3] = 0
        allRevealed = true
        const cb = rippleCbs[i]
        rippleCbs[i] = null
        if (cb) doneCbs.push(cb)
      } else {
        alive++
      }
    }
    try {
      render()
      opts.onFrame?.()
    } catch {
      // 渲染异常（如 WebGL 上下文丢失）：终止循环并回调全部涟漪，让调用方收尾切主题，
      // 否则水面 canvas 会以最后一帧残留全屏，永远无法被 finalize 移除
      for (let i = 0; i < MAX_RIPPLES; i++) {
        const cb = rippleCbs[i]
        rippleCbs[i] = null
        if (cb) cb()
      }
      running = false
      return
    }
    for (const cb of doneCbs) cb()
    if (alive === 0) {
      running = false // 涟漪全部播完：停循环，等待调用方 finish 收尾
      return
    }
    raf = requestAnimationFrame(loop)
  }

  const start = () => {
    if (finished || running) return
    running = true
    raf = requestAnimationFrame(loop)
  }

  const addRipple = (x: number, y: number, ageSec: number, cb?: () => void): number => {
    if (finished) return -1
    let slot = -1
    for (let i = 0; i < MAX_RIPPLES; i++) {
      if (rippleData[i * 4 + 3] <= 0) {
        slot = i
        break
      }
    }
    if (slot < 0) return -1 // 已满：丢弃（调用方 teardown 最旧）
    const xPx = x * scale
    const yPx = centerYFlip - y * scale // y-up 位图像素
    rippleData[slot * 4] = xPx
    rippleData[slot * 4 + 1] = yPx
    rippleData[slot * 4 + 2] = ageSec
    rippleData[slot * 4 + 3] = AMPLITUDE
    rippleStart[slot] = performance.now() - ageSec * 1000 // 让首帧 age 正好 = ageSec（接续）
    rippleCbs[slot] = cb ?? null
    start()
    return slot
  }

  const removeRipple = (slot: number): void => {
    if (slot < 0 || slot >= MAX_RIPPLES) return
    rippleData[slot * 4 + 3] = 0
    rippleCbs[slot] = null
  }

  return {
    addRipple,
    removeRipple,
    setThemes: (themeNew, themeOld) => {
      // 真实位图尺寸可能与占位 canvas 不同：画布尺寸跟随位图（渲染分辨率 = 位图分辨率，
      // 1:1 采样；WebGL 不会在尺寸变化后自动重置 viewport，须手动设置，否则只渲染左下角）
      const ref = themeNew ?? themeOld
      if (ref && (canvas.width !== ref.width || canvas.height !== ref.height)) {
        canvas.width = ref.width
        canvas.height = ref.height
        gl.viewport(0, 0, canvas.width, canvas.height)
      }
      uploadTex(texNew, themeNew)
      uploadTex(texOld, themeOld)
      // 连点反向：揭示目标翻转，解除全场揭示锁定——已揭示区域此刻显示的是旧目标
      // （= 新的 uBgOld），由新涟漪按新目标重新揭示
      allRevealed = false
    },
    setHasContent: (b) => {
      hasContent = b
    },
    finish: () => finishNow(),
  }
}

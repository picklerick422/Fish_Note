/**
 * 真实液体水波引擎 —— 高度场波动方程实时模拟（参考 reference/index.html 水面涟漪）。
 *
 * 兼容性最大化（ArkWeb）：WebGL1 + RGBA8 纹理，高度以 16 位定点编码进 r/g 通道，
 * 不依赖任何浮点纹理扩展。模拟层用 ping-pong FBO 迭代离散波动方程（多波天然叠加）；
 * 渲染层用高度梯度做全屏折射——采样新旧两主题页面位图（孔内新 / 孔外旧，混合带
 * 平滑过渡），波峰经过处所有组件内容被真扭曲，并叠加光影/高光。
 *
 * 水面 canvas 全屏不透明（调用方挂在最高 z 层），动画结束淡出后由调用方摘除。
 * 圆孔半径与调用方 DOM 圆孔 mask 同步（同曲线 t^0.7，onFrame 回调）。
 */

/** 动画总时长 ms（含扩散与余波，结束时 JS 侧淡出 150ms） */
export const RIPPLE_DURATION = 2000
/** 模拟场分辨率上限（参考文件 SIM_MAX） */
const SIM_MAX = 640
/** 每帧模拟步数：波动方程波速 √2 格/步 → 全屏（≤640 格）约 1.9s 覆盖，与总时长匹配 */
const STEPS = 4
/** 阻尼：波的衰减速度。单次动画场景下调高（0.999），让主波跨全屏仍明显、尾波快速变淡 */
const DAMPING = 0.999
/** 折射量（UV 空间）：峰值位移 ≈ 0.007 × 视口宽度，组件内容被真扭曲又不过度 */
const REFRACT = 0.007
/** 主题混合带（像素）：孔缘处新旧位图平滑过渡，接缝不可见 */
const MIX_BAND = 26

/** 16 位定点高度编解码（存入 RGBA8 的两个通道） */
const CODEC = `
vec2 encodeH(float h){
  float v = clamp(h * 0.5 + 0.5, 0.0, 1.0) * 65535.0;
  float hi = floor(v / 256.0);
  float lo = floor(v - hi * 256.0);
  return vec2(hi, lo) / 255.0;
}
float decodeH(vec2 rg){
  float v = (rg.x * 255.0 * 256.0 + rg.y * 255.0) / 65535.0;
  return v * 2.0 - 1.0;
}
`

const VS = `
attribute vec2 aPos;
varying vec2 vUv;
void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`

/** 波动方程模拟：rg = 当前高度, ba = 上一帧高度 */
const FS_SIM = `
precision highp float;
uniform sampler2D uState;
uniform vec2  uTexel;
uniform float uDamping;
varying vec2 vUv;
${CODEC}
float H(vec2 uv){ return decodeH(texture2D(uState, uv).rg); }
void main(){
  vec4 s = texture2D(uState, vUv);
  float c = decodeH(s.rg);
  float p = decodeH(s.ba);
  float l = H(vUv - vec2(uTexel.x, 0.0));
  float r = H(vUv + vec2(uTexel.x, 0.0));
  float d = H(vUv - vec2(0.0, uTexel.y));
  float u = H(vUv + vec2(0.0, uTexel.y));
  // next = 邻域均值*2 - prev（离散波动方程）
  float next = (l + r + u + d) * 0.5 - p;
  next *= uDamping;
  // 边缘吸收，避免反射假波
  vec2 edge = smoothstep(vec2(0.0), uTexel * 10.0, vUv)
            * smoothstep(vec2(0.0), uTexel * 10.0, vec2(1.0) - vUv);
  next *= edge.x * edge.y;
  gl_FragColor = vec4(encodeH(next), encodeH(c));
}`

/** 注入水滴：在点击处叠加高斯脉冲 */
const FS_DROP = `
precision highp float;
uniform sampler2D uState;
uniform vec2  uCenter;
uniform float uRadius;
uniform float uStrength;
uniform float uAspect;
varying vec2 vUv;
${CODEC}
void main(){
  vec4 s = texture2D(uState, vUv);
  float h = decodeH(s.rg);
  vec2 d = vUv - uCenter; d.x *= uAspect;
  h += uStrength * exp(-dot(d, d) / (uRadius * uRadius));
  gl_FragColor = vec4(encodeH(h), s.ba);
}`

/** 渲染：全屏折射（新旧主题位图 mix）+ 光影 + 高光。水面覆盖一切（alpha=1） */
const FS_RENDER = `
precision highp float;
uniform sampler2D uState;
uniform sampler2D uBgNew;
uniform sampler2D uBgOld;
uniform vec2  uTexel;
uniform vec2  uSize;
uniform vec2  uCenterPx;
uniform float uFront;
uniform float uMixBand;
uniform float uRefract;
varying vec2 vUv;
${CODEC}
float H(vec2 uv){ return decodeH(texture2D(uState, uv).rg); }
void main(){
  float hC = H(vUv);
  float hL = H(vUv - vec2(uTexel.x, 0.0));
  float hR = H(vUv + vec2(uTexel.x, 0.0));
  float hD = H(vUv - vec2(0.0, uTexel.y));
  float hU = H(vUv + vec2(0.0, uTexel.y));
  vec2 grad = vec2(hR - hL, hU - hD);

  // 主题混合：孔内新 / 孔外旧（与 DOM 圆孔 mask 同曲线同步）
  float d = length(vUv * uSize - uCenterPx);
  float mixT = smoothstep(uFront - uMixBand, uFront + uMixBand, d);

  // 折射：沿高度梯度偏移位图采样，波峰经过处组件内容被真扭曲
  vec2 off = grad * uRefract;
  vec3 col = mix(
    texture2D(uBgNew, vUv + off).rgb,
    texture2D(uBgOld, vUv + off).rgb,
    mixT
  );

  // 水体固有色
  col *= vec3(0.96, 0.99, 1.01);

  // 光影：波峰亮 / 波谷暗
  vec3 N = normalize(vec3(-grad * 6.0, 1.0));
  vec3 L = normalize(vec3(-0.45, 0.55, 0.70));
  float diff = clamp(dot(N, L), 0.0, 1.0);
  col *= 0.86 + 0.26 * diff;
  col += vec3(0.10, 0.14, 0.16) * hC * 2.2;
  col -= vec3(0.06, 0.08, 0.09) * max(-hC, 0.0) * 3.0;

  // 高光：波峰棱线上的镜面亮斑
  vec3 Hv = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(clamp(dot(N, Hv), 0.0, 1.0), 90.0);
  col += vec3(1.0, 0.98, 0.92) * spec * 0.85;

  gl_FragColor = vec4(col, 1.0);
}`

export interface RippleWaterOptions {
  /** 全屏水面 canvas（调用方已挂到最高 z 层） */
  canvas: HTMLCanvasElement
  /** 新主题位图（孔内）；同色切换与 themeOld 传同一张 */
  themeNew: HTMLCanvasElement | null
  /** 旧主题位图（孔外） */
  themeOld: HTMLCanvasElement | null
  /** 点击点（视口 CSS 坐标） */
  cx: number
  cy: number
  viewW: number
  viewH: number
  /** 圆孔覆盖全视口所需最大半径（视口 px） */
  maxR: number
  /** 初始进度（位图异步就绪后的接续点：p0 = 已过时间 / RIPPLE_DURATION） */
  p0?: number
  /** 每帧进度回调：调用方同步 DOM 圆孔 mask（同曲线 t^0.7） */
  onFrame?: (p: number, r: number) => void
  /** 动画结束（含 150ms 淡出后） */
  onDone: () => void
}

export interface RippleWaterHandle {
  /** 提前销毁：取消渲染循环，立即淡出并回调 onDone */
  finish: () => void
}

interface GLProgram {
  p: WebGLProgram
  u: Record<string, WebGLUniformLocation | null>
}

export function createRippleWater(opts: RippleWaterOptions): RippleWaterHandle | null {
  const { canvas } = opts
  const gl =
    (canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false }) as WebGLRenderingContext | null) ||
    (canvas.getContext('experimental-webgl', { alpha: false, antialias: false }) as WebGLRenderingContext | null)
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
      u[info.name] = gl.getUniformLocation(p, info.name)
    }
    return { p, u }
  }

  let simProg: GLProgram, dropProg: GLProgram, renderProg: GLProgram
  try {
    simProg = makeProgram(FS_SIM, 'sim')
    dropProg = makeProgram(FS_DROP, 'drop')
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
  const scale = canvas.width / opts.viewW
  const makeTex = (src: HTMLCanvasElement | null): WebGLTexture => {
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    if (src) {
      // canvas 2D 的 y 轴向下，WebGL 纹理 v=0 在底部：翻转后位图才不上下颠倒
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]))
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }
  const texNew = makeTex(opts.themeNew)
  const texOld = makeTex(opts.themeOld)

  // 模拟场（RGBA8 ping-pong）
  const makeSimTarget = (
    w: number,
    h: number,
  ): { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number } | null => {
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    // 16 位编码的两个通道不能被线性插值
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null
    gl.clearColor(127 / 255, 1, 127 / 255, 1) // = encodeH(0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return { tex, fbo, w, h }
  }
  const simScale = Math.min(1, SIM_MAX / Math.max(opts.viewW, opts.viewH))
  const simW = Math.max(64, Math.round(opts.viewW * simScale))
  const simH = Math.max(64, Math.round(opts.viewH * simScale))
  const simA = makeSimTarget(simW, simH)
  const simB = makeSimTarget(simW, simH)
  if (!simA || !simB) return null
  let simCur = simA
  let simNext = simB

  const runPass = (prog: GLProgram, target: ReturnType<typeof makeSimTarget> | null, setup: (u: GLProgram['u']) => void) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null)
    gl.viewport(0, 0, target ? target.w : canvas.width, target ? target.h : canvas.height)
    gl.useProgram(prog.p)
    setup(prog.u)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  // 开场注入：单颗主滴（大半径平滑脉冲——波列少，一道波跨过全屏）
  const aspect = simW / simH
  const drops = [{ cx: opts.cx / opts.viewW, cy: 1 - opts.cy / opts.viewH, radius: 0.045, strength: 1.3 }]
  for (const d of drops) {
    runPass(dropProg, simNext, (u) => {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, simCur.tex)
      gl.uniform1i(u.uState, 0)
      gl.uniform2f(u.uCenter, d.cx, d.cy)
      gl.uniform1f(u.uRadius, d.radius)
      gl.uniform1f(u.uStrength, d.strength)
      gl.uniform1f(u.uAspect, aspect)
    })
    const tmp = simCur
    simCur = simNext
    simNext = tmp
  }

  const centerPx = [opts.cx * scale, opts.cy * scale]
  const mixBandPx = MIX_BAND * scale
  const maxRPx = opts.maxR * scale
  const s0 = performance.now()
  const p0 = opts.p0 ?? 0
  let raf = 0
  let finished = false

  const render = (p: number) => {
    const front = maxRPx * Math.pow(p, 0.7)
    runPass(renderProg, null, (u) => {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, simCur.tex)
      gl.uniform1i(u.uState, 0)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, texNew)
      gl.uniform1i(u.uBgNew, 1)
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_2D, texOld)
      gl.uniform1i(u.uBgOld, 2)
      gl.uniform2f(u.uTexel, 1 / simW, 1 / simH)
      gl.uniform2f(u.uSize, canvas.width, canvas.height)
      gl.uniform2f(u.uCenterPx, centerPx[0], centerPx[1])
      gl.uniform1f(u.uFront, front)
      gl.uniform1f(u.uMixBand, mixBandPx)
      gl.uniform1f(u.uRefract, REFRACT)
    })
    opts.onFrame?.(p, opts.maxR * Math.pow(p, 0.7))
  }

  const finishNow = () => {
    if (finished) return
    finished = true
    cancelAnimationFrame(raf)
    canvas.style.transition = 'opacity 0.15s'
    canvas.style.opacity = '0'
    window.setTimeout(opts.onDone, 160)
  }

  const loop = (now: number) => {
    if (finished) return
    const p = Math.min(1, p0 + (now - s0) / RIPPLE_DURATION)
    // 波动模拟
    for (let i = 0; i < STEPS; i++) {
      runPass(simProg, simNext, (u) => {
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, simCur.tex)
        gl.uniform1i(u.uState, 0)
        gl.uniform2f(u.uTexel, 1 / simW, 1 / simH)
        gl.uniform1f(u.uDamping, DAMPING)
      })
      const tmp = simCur
      simCur = simNext
      simNext = tmp
    }
    render(p)
    if (p < 1) raf = requestAnimationFrame(loop)
    else finishNow()
  }
  raf = requestAnimationFrame(loop)

  return {
    finish: () => finishNow(),
  }
}

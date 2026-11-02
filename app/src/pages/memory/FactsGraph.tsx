/**
 * 事实与证据 · 双链知识图谱（力导向）。
 *
 * 布局参照 Obsidian Graph View：节点自由分布（d3-force 力导向）、可拖动节点并固定位置、
 * 滚轮缩放、拖动空白平移；悬停任一节点高亮整条关联链。
 *
 * 节点分两层：
 * - 事实节点（大圆，按证据数量定大小）：长期画像里提炼出的事实；
 * - 时间线节点（小圆，按事件块时长定大小）：记忆时间线里的全部事件块，块越大表示投入越久。
 * 事实与其证据块之间是实线证据边；两个事实共享同一证据时画虚线双链。
 *
 * 性能：节点可达数百个，因此力模拟的每帧位置更新直接写 DOM（requestAnimationFrame 节流），
 * 不经过 React 重渲染；块节点名称按节点大小与当前缩放分级显示（放得足够大才出现），
 * 避免低缩放时文字互相重叠。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from 'd3-force'
import type { Simulation, SimulationLinkDatum, SimulationNodeDatum } from 'd3-force'
import { dateKey } from '@/lib/date'
import { autoDayShort } from '@/pages/reports/reportUtils'
import { cn } from '@/lib/utils'
import type { EventBlock, ProfileFact } from '@/types/memory'

const MIN_SCALE = 0.28
const MAX_SCALE = 3.2
/** 时间线最多渲染的事件块数量（按时间倒序取最近的，避免极端数据拖垮渲染） */
const MAX_TIMELINE_BLOCKS = 240

const KIND_LABEL: Record<ProfileFact['kind'], string> = {
  thread: '项目线索',
  rhythm: '节奏',
  preference: '偏好',
}

const KIND_COLOR: Record<ProfileFact['kind'], string> = {
  thread: 'fill-brand-500',
  rhythm: 'fill-blue',
  preference: 'fill-ai-500',
}

const KIND_DOT: Record<ProfileFact['kind'], string> = {
  thread: 'bg-brand-500',
  rhythm: 'bg-blue',
  preference: 'bg-ai-500',
}

const KIND_BADGE: Record<ProfileFact['kind'], string> = {
  thread: 'bg-brand-50 text-brand-700',
  rhythm: 'bg-blue-soft text-blue',
  preference: 'bg-ai-50 text-ai-600',
}

function dayKeyOf(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : dateKey(new Date(value))
}

function evidenceKeyOf(dayKey: string, blockId?: string): string {
  return `${dayKey}|${blockId ?? ''}`
}

/** 去掉引号、空白归一 */
function cleanText(text: string): string {
  return text.replace(/[「」]/g, '').replace(/\s+/g, ' ').trim()
}

/** 按字数拆行（最多 maxLines 行，超出时最后一行省略） */
function wrapLabel(text: string, perLine: number, maxLines: number): string[] {
  const clean = cleanText(text)
  if (!clean) return ['']
  const lines: string[] = []
  for (let index = 0; index < clean.length && lines.length < maxLines; index += perLine) {
    lines.push(clean.slice(index, index + perLine))
  }
  if (clean.length > perLine * maxLines) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, perLine - 1)}…`
  }
  return lines
}

function clockLabel(startAt?: string): string {
  if (!startAt) return ''
  const date = new Date(startAt)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 事件块时长（分钟，至少 1） */
function blockMinutes(block: EventBlock): number {
  const start = new Date(block.startAt).getTime()
  const end = new Date(block.endAt).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 1
  return Math.max(1, Math.round((end - start) / 60000))
}

interface GraphNode extends SimulationNodeDatum {
  id: string
  kind: 'fact' | 'block'
  /** 绘制半径（事实按证据数、事件块按时长） */
  radius: number
  /** 已拆行的标签文字 */
  label: string[]
  /** 悬停 title 用的完整说明 */
  title: string
  /** 事实正文（详情条用） */
  fact?: ProfileFact
  dayKey?: string
  blockId?: string
  /** 关联的事实 id（事件块节点用于判定高亮） */
  factIds: string[]
}

interface GraphLink extends SimulationLinkDatum<GraphNode> {
  type: 'evidence' | 'timeline' | 'chain-strong' | 'chain-weak'
}

interface GraphData {
  nodes: GraphNode[]
  links: GraphLink[]
  nodeById: Map<string, GraphNode>
  blockCount: number
}

/**
 * 把事实、时间线事件块整理成力导向图数据。
 * 时间线块按传入顺序（时间倒序）取最近的部分，保证节点数量可控。
 */
function buildGraph(facts: ProfileFact[], blocks: Record<string, EventBlock>, timelineBlockIds: string[]): GraphData {
  const nodes: GraphNode[] = []
  const nodeById = new Map<string, GraphNode>()
  const links: GraphLink[] = []

  const addNode = (node: GraphNode): GraphNode => {
    const existing = nodeById.get(node.id)
    if (existing) return existing
    nodeById.set(node.id, node)
    nodes.push(node)
    return node
  }

  // 1. 时间线事件块（含事实证据指向的块）：小圆，时长越长越大
  const blockIds = new Set<string>()
  for (const blockId of timelineBlockIds.slice(0, MAX_TIMELINE_BLOCKS)) blockIds.add(blockId)
  for (const fact of facts) {
    for (const evidence of fact.evidence) if (evidence.blockId) blockIds.add(evidence.blockId)
  }
  for (const blockId of blockIds) {
    const block = blocks[blockId]
    if (!block) continue
    const minutes = blockMinutes(block)
    const radius = Math.min(6.2, Math.max(2.6, 2.6 + Math.sqrt(minutes) * 0.42))
    addNode({
      id: `b:${blockId}`,
      kind: 'block',
      radius,
      label: wrapLabel(block.title, 10, 2),
      title: `${autoDayShort(dayKeyOf(block.dateKey))} ${clockLabel(block.startAt)} ${block.title}`.trim(),
      dayKey: block.dateKey,
      blockId,
      factIds: [],
    })
  }
  const blockCount = nodes.length

  // 2. 只精确到「日」的证据：独立小节点
  for (const fact of facts) {
    for (const evidence of fact.evidence) {
      if (evidence.blockId && blocks[evidence.blockId]) continue
      const key = evidenceKeyOf(evidence.dayKey)
      addNode({
        id: `d:${key}`,
        kind: 'block',
        radius: 3.2,
        label: [autoDayShort(dayKeyOf(evidence.dayKey))],
        title: `${autoDayShort(dayKeyOf(evidence.dayKey))}（当日整体）`,
        dayKey: evidence.dayKey,
        factIds: [],
      })
    }
  }

  // 3. 事实节点：大圆，证据越多越大
  for (const fact of facts) {
    addNode({
      id: `f:${fact.id}`,
      kind: 'fact',
      radius: Math.min(9.4, 7 + fact.evidence.length * 0.6),
      label: wrapLabel(fact.text, 13, 2),
      title: fact.text,
      fact,
      factIds: [fact.id],
    })
  }

  // 4. 证据边（事实 → 事件块 / 日）
  for (const fact of facts) {
    const factNode = nodeById.get(`f:${fact.id}`)
    if (!factNode) continue
    for (const evidence of fact.evidence) {
      const target =
        evidence.blockId && blocks[evidence.blockId]
          ? nodeById.get(`b:${evidence.blockId}`)
          : nodeById.get(`d:${evidenceKeyOf(evidence.dayKey)}`)
      if (!target) continue
      links.push({ source: factNode.id, target: target.id, type: 'evidence' })
      if (!target.factIds.includes(fact.id)) target.factIds.push(fact.id)
    }
  }

  // 4.5 时间线相邻链：同一天内相邻的事件块相连，让时间线在图中成链
  let previousTimelineNode: GraphNode | null = null
  for (const blockId of timelineBlockIds.slice(0, MAX_TIMELINE_BLOCKS)) {
    const node = nodeById.get(`b:${blockId}`)
    if (!node) continue
    if (previousTimelineNode && previousTimelineNode.dayKey === node.dayKey) {
      links.push({ source: previousTimelineNode.id, target: node.id, type: 'timeline' })
    }
    previousTimelineNode = node
  }

  // 5. 双链：两个事实指向同一条证据 → 虚线关联；同块更强、仅同日更弱
  const factNodes = nodes.filter((node) => node.kind === 'fact')
  for (let i = 0; i < factNodes.length; i += 1) {
    for (let j = i + 1; j < factNodes.length; j += 1) {
      const keysA = new Set(
        factNodes[i].fact?.evidence.map((evidence) => evidenceKeyOf(evidence.dayKey, evidence.blockId)) ?? [],
      )
      let shared: string | null = null
      for (const evidence of factNodes[j].fact?.evidence ?? []) {
        const key = evidenceKeyOf(evidence.dayKey, evidence.blockId)
        if (keysA.has(key)) {
          shared = key
          break
        }
      }
      if (shared) {
        links.push({
          source: factNodes[i].id,
          target: factNodes[j].id,
          type: shared.split('|')[1] ? 'chain-strong' : 'chain-weak',
        })
      }
    }
  }

  // 6. 初始位置：事实在内圈，事件块在外圈均分，减少力模拟开局乱跳
  const seed = (list: GraphNode[], radius: number) => {
    list.forEach((node, index) => {
      const angle = -Math.PI / 2 + (index / Math.max(list.length, 1)) * Math.PI * 2
      node.x = Math.cos(angle) * radius
      node.y = Math.sin(angle) * radius
    })
  }
  const blockNodes = nodes.filter((node) => node.kind === 'block')
  seed(factNodes, 96)
  seed(blockNodes, 140)
  // 外圈交错两层，避免大量块挤成一条线
  blockNodes.forEach((node, index) => {
    if (index % 2 === 1) {
      node.x = (node.x ?? 0) * 1.22
      node.y = (node.y ?? 0) * 1.22
    }
  })

  return { nodes, links, nodeById, blockCount }
}

interface FactsGraphProps {
  facts: ProfileFact[]
  /** 全量事件块表（查找标题、时长） */
  blocks: Record<string, EventBlock>
  /** 时间线上的事件块 id（时间倒序） */
  timelineBlockIds: string[]
  onOpenBlock: (blockId: string) => void
  onOpenDay: (day: string) => void
}

interface ViewState {
  panX: number
  panY: number
  scale: number
}

type DragState =
  | {
      mode: 'node'
      node: GraphNode
      offsetX: number
      offsetY: number
      startClientX: number
      startClientY: number
      moved: boolean
    }
  | {
      mode: 'canvas'
      startClientX: number
      startClientY: number
      panX: number
      panY: number
      moved: boolean
    }
  | null

type LinkElement = SVGLineElement | SVGPathElement

const INITIAL_VIEW: ViewState = { panX: 0, panY: 0, scale: 0.85 }
const INITIAL_SIZE = { w: 880, h: 440 }

/** 块节点名称的显示阈值：节点越大越早出现（缩放分级 LOD） */
function blockLabelThreshold(radius: number): number {
  if (radius >= 5) return 0.8
  if (radius >= 4) return 1.05
  return 1.35
}

export default function FactsGraph({ facts, blocks, timelineBlockIds, onOpenBlock, onOpenDay }: FactsGraphProps) {
  const graph = useMemo(() => buildGraph(facts, blocks, timelineBlockIds), [facts, blocks, timelineBlockIds])
  const hostRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const simRef = useRef<Simulation<GraphNode, undefined> | null>(null)
  const dragRef = useRef<DragState>(null)
  const nodeElsRef = useRef(new Map<string, SVGGElement>())
  const linkElsRef = useRef(new Map<number, LinkElement>())
  const graphRef = useRef(graph)
  graphRef.current = graph

  const [hover, setHover] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const [size, setSize] = useState(INITIAL_SIZE)
  const [view, setView] = useState<ViewState>(INITIAL_VIEW)
  const viewRef = useRef(view)
  viewRef.current = view

  // 画布跟随容器铺满：viewBox 用容器像素尺寸，世界坐标 = 像素
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const measure = () => {
      const rect = host.getBoundingClientRect()
      setSize({
        w: Math.max(320, Math.round(rect.width)),
        h: Math.max(240, Math.round(rect.height)),
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  /** 把模拟坐标直接写进 DOM（每帧一次，绕开 React 重渲染） */
  const applyPositions = useCallback(() => {
    const current = graphRef.current
    for (const [id, element] of nodeElsRef.current) {
      const node = current.nodeById.get(id)
      if (node) element.setAttribute('transform', `translate(${node.x ?? 0}, ${node.y ?? 0})`)
    }
    for (const [index, element] of linkElsRef.current) {
      const link = current.links[index]
      if (!link) continue
      const source = typeof link.source === 'object' ? link.source : current.nodeById.get(String(link.source))
      const target = typeof link.target === 'object' ? link.target : current.nodeById.get(String(link.target))
      if (!source || !target) continue
      const sx = source.x ?? 0
      const sy = source.y ?? 0
      const tx = target.x ?? 0
      const ty = target.y ?? 0
      if (link.type === 'evidence' || link.type === 'timeline') {
        const line = element as SVGLineElement
        line.setAttribute('x1', String(sx))
        line.setAttribute('y1', String(sy))
        line.setAttribute('x2', String(tx))
        line.setAttribute('y2', String(ty))
      } else {
        const path = element as SVGPathElement
        const mx = (sx + tx) / 2 - (ty - sy) * 0.14
        const my = (sy + ty) / 2 + (tx - sx) * 0.14
        path.setAttribute('d', `M ${sx} ${sy} Q ${mx} ${my} ${tx} ${ty}`)
      }
    }
  }, [])

  /** 视图自适应：把全部节点装进画布（留出提示条与标签边距） */
  const fitRef = useRef<() => void>(() => {})
  fitRef.current = () => {
    if (graph.nodes.length === 0) return
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const node of graph.nodes) {
      const x = node.x ?? 0
      const y = node.y ?? 0
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
    const padX = 80
    const padTop = 52
    const padBottom = 56
    const width = Math.max(size.w - padX * 2, 120)
    const height = Math.max(size.h - padTop - padBottom, 120)
    const spanX = Math.max(maxX - minX, 60)
    const spanY = Math.max(maxY - minY, 60)
    const scale = Math.min(Math.max(Math.min(width / spanX, height / spanY, 1.5), MIN_SCALE), MAX_SCALE)
    setView({
      scale,
      panX: -((minX + maxX) / 2) * scale,
      panY: -((minY + maxY) / 2) * scale,
    })
  }

  // 力导向模拟：数据变化时重建；收敛后自适应视图
  useEffect(() => {
    const simulation = forceSimulation<GraphNode>(graph.nodes)
      .force(
        'link',
        forceLink<GraphNode, GraphLink>(graph.links)
          .id((node) => node.id)
          .distance((link) => (link.type === 'timeline' ? 54 : link.type === 'evidence' ? 84 : 128))
          .strength(0.75),
      )
      .force(
        'charge',
        forceManyBody<GraphNode>().strength((node) => (node.kind === 'fact' ? -340 : -60)),
      )
      .force(
        'collide',
        forceCollide<GraphNode>()
          .radius((node) => (node.kind === 'fact' ? node.radius + 78 : node.radius + 11))
          .strength(0.95)
          .iterations(2),
      )
      .force('x', forceX<GraphNode>(0).strength(0.06))
      .force('y', forceY<GraphNode>(0).strength(0.1))
      .on('tick', () => {
        // 每帧最多写一次 DOM
        if (rafRef.current !== null) return
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null
          applyPositions()
        })
      })
      .on('end', () => {
        fitRef.current()
        applyPositions()
      })
    simRef.current = simulation

    // 尊重「减少动态效果」：直接收敛，不播放布局动画
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      simulation.stop()
      for (let i = 0; i < 260; i += 1) simulation.tick()
      fitRef.current()
      applyPositions()
    }

    return () => {
      simulation.stop()
      simulation.on('tick', null)
      simulation.on('end', null)
      simRef.current = null
    }
  }, [graph, applyPositions])

  const rafRef = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  // 屏幕坐标 → 世界坐标
  const toWorld = useCallback(
    (clientX: number, clientY: number) => {
      const rect = svgRef.current?.getBoundingClientRect()
      if (!rect) return { x: 0, y: 0 }
      const current = viewRef.current
      return {
        x: (clientX - rect.left - size.w / 2 - current.panX) / current.scale,
        y: (clientY - rect.top - size.h / 2 - current.panY) / current.scale,
      }
    },
    [size],
  )

  // 滚轮缩放：以指针为锚点（React 的 wheel 监听是 passive，需原生注册）
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = svg.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      setView((current) => {
        const factor = Math.exp(-event.deltaY * 0.0016)
        const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale * factor))
        const worldX = (px - size.w / 2 - current.panX) / current.scale
        const worldY = (py - size.h / 2 - current.panY) / current.scale
        return {
          scale: nextScale,
          panX: px - size.w / 2 - worldX * nextScale,
          panY: py - size.h / 2 - worldY * nextScale,
        }
      })
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [size, graph])

  const active = hover ?? picked
  const activeFactId = active?.startsWith('f:') ? active.slice(2) : null
  const activeBlockNode = active ? graph.nodeById.get(active) : undefined

  /** 两个事实是否共享至少一条证据（即双链相连） */
  const sharesEvidence = (factA: ProfileFact, factB: ProfileFact): boolean => {
    const keys = new Set(factA.evidence.map((evidence) => evidenceKeyOf(evidence.dayKey, evidence.blockId)))
    return factB.evidence.some((evidence) => keys.has(evidenceKeyOf(evidence.dayKey, evidence.blockId)))
  }

  const isFactLit = (factId: string): boolean => {
    if (!active) return true
    if (activeFactId) {
      if (activeFactId === factId) return true
      // 悬停/选中事实时，双链另一端的相邻事实一起高亮（与 Obsidian 一致）
      const activeFact = facts.find((fact) => fact.id === activeFactId)
      const other = facts.find((fact) => fact.id === factId)
      return activeFact && other ? sharesEvidence(activeFact, other) : false
    }
    // 悬停事件块：引用它的事实高亮
    return activeBlockNode?.factIds.includes(factId) ?? false
  }

  const isBlockLit = (node: GraphNode): boolean => {
    if (!active) return true
    if (activeBlockNode) {
      if (activeBlockNode.id === node.id) return true
      // 悬停事实：它引用的事件块
      const factNode = activeFactId ? facts.find((fact) => fact.id === activeFactId) : null
      return (
        factNode?.evidence.some(
          (evidence) => node.blockId === evidence.blockId || (!evidence.blockId && node.dayKey === evidence.dayKey),
        ) ?? false
      )
    }
    return false
  }

  const dim = (lit: boolean) => (active && !lit ? 0.2 : 1)
  const pickedFact = picked ? facts.find((fact) => fact.id === picked.slice(2)) ?? null : null

  const handleFactClick = (fact: ProfileFact) => {
    setPicked((current) => (current === `f:${fact.id}` ? null : `f:${fact.id}`))
  }

  const handleBlockClick = (node: GraphNode) => {
    if (node.blockId) onOpenBlock(node.blockId)
    else if (node.dayKey) onOpenDay(node.dayKey)
  }

  // 空白处按下：开始平移画布
  const handleCanvasPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return
    dragRef.current = {
      mode: 'canvas',
      startClientX: event.clientX,
      startClientY: event.clientY,
      panX: view.panX,
      panY: view.panY,
      moved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleNodePointerDown = (event: ReactPointerEvent<SVGGElement>, node: GraphNode) => {
    if (event.button !== 0) return
    event.stopPropagation()
    const world = toWorld(event.clientX, event.clientY)
    dragRef.current = {
      mode: 'node',
      node,
      offsetX: world.x - (node.x ?? 0),
      offsetY: world.y - (node.y ?? 0),
      startClientX: event.clientX,
      startClientY: event.clientY,
      moved: false,
    }
    node.fx = node.x
    node.fy = node.y
    simRef.current?.alphaTarget(0.25).restart()
    svgRef.current?.setPointerCapture(event.pointerId)
  }

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag) return
    if (Math.abs(event.clientX - drag.startClientX) + Math.abs(event.clientY - drag.startClientY) > 4) {
      drag.moved = true
    }

    if (drag.mode === 'canvas') {
      const dx = event.clientX - drag.startClientX
      const dy = event.clientY - drag.startClientY
      setView({ panX: drag.panX + dx, panY: drag.panY + dy, scale: viewRef.current.scale })
    } else {
      const world = toWorld(event.clientX, event.clientY)
      drag.node.fx = world.x - drag.offsetX
      drag.node.fy = world.y - drag.offsetY
      simRef.current?.alphaTarget(0.25).restart()
    }
  }

  const handlePointerUp = () => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    if (drag.mode === 'node') {
      simRef.current?.alphaTarget(0)
      // 没怎么移动 = 点击：事实切换选中，事件块跳转
      if (!drag.moved) {
        if (drag.node.kind === 'fact' && drag.node.fact) handleFactClick(drag.node.fact)
        else if (drag.node.kind === 'block') handleBlockClick(drag.node)
      }
    } else if (!drag.moved) {
      setPicked(null)
    }
  }

  return (
    <div>
      <div
        ref={hostRef}
        className="relative h-[400px] overflow-hidden rounded-xl border border-line bg-surface sm:h-[500px]"
      >
        {facts.length === 0 ? (
          <p className="flex h-full items-center justify-center px-6 text-center text-sm text-ink-400">
            还没有可验证的事实，确认几天记忆后会自动汇总。
          </p>
        ) : (
          <svg
            ref={svgRef}
            viewBox={`0 0 ${size.w} ${size.h}`}
            className="block size-full select-none"
            style={{ touchAction: 'none' }}
            role="application"
            aria-label="事实与证据双链关联图"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <g transform={`translate(${size.w / 2 + view.panX}, ${size.h / 2 + view.panY}) scale(${view.scale})`}>
              {/* 连线层 */}
              {graph.links.map((link, index) => {
                const source =
                  typeof link.source === 'object' ? link.source : graph.nodeById.get(String(link.source))
                const target =
                  typeof link.target === 'object' ? link.target : graph.nodeById.get(String(link.target))
                if (!source || !target) return null
                const sx = source.x ?? 0
                const sy = source.y ?? 0
                const tx = target.x ?? 0
                const ty = target.y ?? 0

                if (link.type === 'timeline') {
                  const lit = isBlockLit(source) && isBlockLit(target)
                  return (
                    <line
                      key={`t-${index}`}
                      ref={(element) => {
                        if (element) linkElsRef.current.set(index, element)
                        else linkElsRef.current.delete(index)
                      }}
                      x1={sx}
                      y1={sy}
                      x2={tx}
                      y2={ty}
                      className={cn('stroke-ink-300', active && lit && 'stroke-brand-300')}
                      strokeWidth={active && lit ? 1.4 : 0.7}
                      opacity={active ? dim(lit) * 0.8 : 0.5}
                    />
                  )
                }

                if (link.type === 'evidence') {
                  const lit = isFactLit(source.fact?.id ?? '') && isBlockLit(target)
                  return (
                    <line
                      key={`e-${index}`}
                      ref={(element) => {
                        if (element) linkElsRef.current.set(index, element)
                        else linkElsRef.current.delete(index)
                      }}
                      x1={sx}
                      y1={sy}
                      x2={tx}
                      y2={ty}
                      className={cn('stroke-ink-300', active && lit && 'stroke-brand-400')}
                      strokeWidth={active && lit ? 1.7 : 1}
                      opacity={dim(lit)}
                    />
                  )
                }

                // 事实 ↔ 事实 双链（曲线）
                const lit = isFactLit(source.fact?.id ?? '') && isFactLit(target.fact?.id ?? '')
                const mx = (sx + tx) / 2 - (ty - sy) * 0.14
                const my = (sy + ty) / 2 + (tx - sx) * 0.14
                return (
                  <path
                    key={`c-${index}`}
                    ref={(element) => {
                      if (element) linkElsRef.current.set(index, element)
                      else linkElsRef.current.delete(index)
                    }}
                    d={`M ${sx} ${sy} Q ${mx} ${my} ${tx} ${ty}`}
                    fill="none"
                    className="stroke-ai-400"
                    strokeWidth={active && lit ? 1.7 : 1}
                    strokeDasharray={link.type === 'chain-strong' ? '4 3' : '2 5'}
                    opacity={dim(lit) * 0.9}
                  />
                )
              })}

              {/* 节点层（事件块先画、事实后画，保证事实在上层） */}
              {[...graph.nodes].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'block' ? -1 : 1)).map((node) => {
                const lit = node.kind === 'fact' ? isFactLit(node.fact?.id ?? '') : isBlockLit(node)
                const isSelected = picked === node.id
                const isHovered = hover === node.id
                const x = node.x ?? 0
                const y = node.y ?? 0
                const showLabel =
                  node.kind === 'fact' || isSelected || isHovered || view.scale >= blockLabelThreshold(node.radius)
                // 标签在屏幕上保持可读：默认 1 倍，放大最多再放大 1.35 倍
                const labelFactor = Math.min(1.35, Math.max(1, view.scale)) / view.scale
                return (
                  <g
                    key={node.id}
                    ref={(element) => {
                      if (element) nodeElsRef.current.set(node.id, element)
                      else nodeElsRef.current.delete(node.id)
                    }}
                    transform={`translate(${x}, ${y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={node.kind === 'fact' ? `事实：${node.title}` : `事件块：${node.title}`}
                    style={{ cursor: 'pointer', opacity: dim(lit), outline: 'none' }}
                    onPointerDown={(event) => handleNodePointerDown(event, node)}
                    onPointerEnter={() => setHover(node.id)}
                    onPointerLeave={() => setHover((current) => (current === node.id ? null : current))}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      if (node.kind === 'fact' && node.fact) handleFactClick(node.fact)
                      else if (node.kind === 'block') handleBlockClick(node)
                    }}
                  >
                    <title>{node.title}</title>
                    {(isSelected || isHovered) && (
                      <circle
                        r={node.radius + (node.kind === 'fact' ? 7 : 5)}
                        className={cn('fill-brand-100', isSelected && 'stroke-brand-400')}
                        strokeWidth={isSelected ? 1.5 : 0}
                      />
                    )}
                    <circle
                      r={isSelected || isHovered ? node.radius + 1.2 : node.radius}
                      className={cn(
                        node.kind === 'fact'
                          ? KIND_COLOR[node.fact?.kind ?? 'thread']
                          : isHovered || isSelected || activeBlockNode?.factIds.length
                            ? 'fill-brand-400'
                            : 'fill-ink-400',
                        'stroke-surface',
                      )}
                      strokeWidth={node.kind === 'fact' ? 2 : 1.4}
                    />
                    {showLabel ? (
                      <text
                        y={node.radius + (node.kind === 'fact' ? 15 : 12) * labelFactor}
                        textAnchor="middle"
                        className={cn(
                          node.kind === 'fact' ? 'fill-ink-700' : 'fill-ink-500',
                          (isSelected || isHovered) && 'fill-ink-900',
                        )}
                        style={{
                          fontSize: (node.kind === 'fact' ? 11.5 : 9.5) * labelFactor,
                          opacity: node.kind === 'fact' ? 1 : isHovered || isSelected ? 1 : 0.95,
                        }}
                      >
                        {node.label.map((line, lineIndex) => (
                          <tspan key={lineIndex} x={0} dy={lineIndex === 0 ? 0 : 12 * labelFactor}>
                            {line}
                          </tspan>
                        ))}
                      </text>
                    ) : null}
                  </g>
                )
              })}
            </g>
          </svg>
        )}

        {/* 交互提示与重置 */}
        {facts.length > 0 ? (
          <>
            <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-center">
              <span className="rounded-full bg-surface/90 px-2.5 py-0.5 text-[11px] text-ink-400 shadow-sm">
                拖动节点固定位置 · 滚轮缩放 · 放大会显示事件块名称
              </span>
            </div>
            <button
              type="button"
              onClick={() => fitRef.current()}
              className="absolute right-2 top-2 rounded-md border border-line bg-surface/90 px-2 py-1 text-[11px] text-ink-500 shadow-sm transition-colors hover:text-ink-900"
            >
              适应视图
            </button>
          </>
        ) : null}
      </div>

      {/* 图例 */}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 px-1 text-xs text-ink-400">
        {(['thread', 'rhythm', 'preference'] as const).map((kind) => (
          <span key={kind} className="inline-flex items-center gap-1.5">
            <span className={cn('size-2 rounded-full', KIND_DOT[kind])} aria-hidden />
            {KIND_LABEL[kind]}
          </span>
        ))}
        <span className="inline-flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-ink-400" aria-hidden />
          事件块（{graph.blockCount}）
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-px w-5 bg-line" aria-hidden />
          证据
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-px w-5 bg-ink-300/70" aria-hidden />
          时间线相邻
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-5 border-t border-dashed border-ai-400" aria-hidden />
          双链（共享证据）
        </span>
      </div>

      {/* 点击事实：展示全文与可跳转证据 */}
      {pickedFact ? (
        <div className="mt-3 rounded-lg border border-line bg-subtle/60 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn('inline-flex h-5 items-center rounded-xs px-1.5 text-xs font-medium', KIND_BADGE[pickedFact.kind])}
            >
              {KIND_LABEL[pickedFact.kind]}
            </span>
            <span className="text-sm leading-6 text-ink-700">{pickedFact.text}</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-ink-400">证据</span>
            {pickedFact.evidence.map((evidence, index) => {
              const block = evidence.blockId ? blocks[evidence.blockId] : undefined
              return (
                <button
                  key={`${evidence.dayKey}-${evidence.blockId ?? index}`}
                  type="button"
                  onClick={() => (evidence.blockId ? onOpenBlock(evidence.blockId) : onOpenDay(evidence.dayKey))}
                  className="max-w-[180px] truncate rounded-xs bg-surface px-1.5 py-0.5 text-xs text-ink-500 transition-colors hover:bg-brand-50 hover:text-brand-700 tnum"
                  title={block?.title ?? '跳到对应记忆证据'}
                >
                  {autoDayShort(dayKeyOf(evidence.dayKey))}
                  {block?.title ? ` · ${block.title}` : ''}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}

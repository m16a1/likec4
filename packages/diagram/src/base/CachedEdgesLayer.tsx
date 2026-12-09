// SPDX-License-Identifier: MIT
//
// Copyright (c) 2023-2026 Denis Davydkov
// Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.

import { type Viewport, useOnViewportChange, useStore, useStoreApi } from '@xyflow/react'
import { useEffect, useRef } from 'react'

/**
 * WebKit re-rasterizes dashed SVG paths while the viewport is being transformed,
 * which makes large diagrams freeze during pan/zoom on Safari.
 *
 * This layer snapshots the relationship paths to a canvas at the beginning of a
 * viewport interaction and hides the SVG edges while the viewport moves. When
 * the interaction ends, the canvas is hidden and the live SVG is shown again.
 * The canvas is only used during motion, so the diagram is always crisp at rest.
 *
 * It is enabled only on WebKit engines by default; pass `enabled` to force it
 * on/off (useful for testing).
 */

const MARGIN = 240
const MAX_CANVAS_PIXELS = 16_000_000
const REBASE_THRESHOLD = MARGIN - 24

type Paint = string | 'context-stroke' | 'background' | null

type MarkerChild =
  | {
    readonly kind: 'path'
    readonly path: Path2D
    readonly fill: Paint
    readonly stroke: Paint
    readonly strokeWidth: number
    readonly dash: number[]
    readonly lineCap: CanvasLineCap
    readonly lineJoin: CanvasLineJoin
  }
  | {
    readonly kind: 'circle'
    readonly cx: number
    readonly cy: number
    readonly r: number
    readonly fill: Paint
    readonly stroke: Paint
    readonly strokeWidth: number
    readonly dash: number[]
    readonly lineCap: CanvasLineCap
    readonly lineJoin: CanvasLineJoin
  }
  | {
    readonly kind: 'points'
    readonly points: number[]
    readonly closed: boolean
    readonly fill: Paint
    readonly stroke: Paint
    readonly strokeWidth: number
    readonly dash: number[]
    readonly lineCap: CanvasLineCap
    readonly lineJoin: CanvasLineJoin
  }

type EdgeMarker = {
  readonly viewBox: [number, number, number, number]
  readonly refX: number
  readonly refY: number
  readonly markerWidth: number
  readonly markerHeight: number
  readonly markerUnits: 'strokeWidth' | 'userSpaceOnUse'
  readonly alignX: 'min' | 'mid' | 'max'
  readonly alignY: 'min' | 'mid' | 'max'
  readonly meet: boolean
  readonly children: MarkerChild[]
}

type CachedEdge = {
  readonly path: Path2D
  readonly bbox: { x: number; y: number; width: number; height: number }
  readonly stroke: string
  readonly width: number
  readonly dash: number[]
  readonly alpha: number
  readonly opacity: number
  readonly lineCap: CanvasLineCap
  readonly lineJoin: CanvasLineJoin
  readonly markerStart: EdgeMarker | null
  readonly markerEnd: EdgeMarker | null
  readonly start: { x: number; y: number; angle: number } | null
  readonly end: { x: number; y: number; angle: number } | null
}

type CachedEdgesState = {
  readonly domNode: HTMLElement
  readonly pane: HTMLElement
  readonly viewport: HTMLElement
  readonly edgesRoot: HTMLElement
  readonly getViewport: () => Viewport
  readonly canvas: HTMLCanvasElement
  readonly ctx: CanvasRenderingContext2D
  spare: HTMLCanvasElement | null
  spareCtx: CanvasRenderingContext2D | null
  cssW: number
  cssH: number
  dpr: number
  background: string
  cache: Viewport | null
  data: CachedEdge[]
  markers: Map<string, EdgeMarker | null>
  active: boolean
  armed: boolean
  armTimer: number | undefined
  stopTimer: number | undefined
  previousEdgesVisibility: string
  onPointerDown: () => void
  onWheel: () => void
}

function isWebKitEngine(): boolean {
  return typeof navigator !== 'undefined' && navigator.vendor === 'Apple Computer, Inc.'
}

function parseDash(value: string | null | undefined): number[] {
  if (!value || value === 'none') {
    return []
  }
  return value.split(',').map(part => Number.parseFloat(part)).filter(Number.isFinite)
}

function parsePoints(value: string | null): number[] {
  if (!value) {
    return []
  }
  return value.split(/[\s,]+/).map(part => Number.parseFloat(part)).filter(Number.isFinite)
}

function parseUrlId(value: string | null): string | null {
  if (!value) {
    return null
  }
  const match = /url\(\s*['"]?#([^)'"]+)['"]?\s*\)/.exec(value)
  return match?.[1] ?? null
}

function parseViewBox(value: string | null): [number, number, number, number] {
  if (!value) {
    return [0, 0, 1, 1]
  }
  const parts = value.split(/[\s,]+/).map(part => Number.parseFloat(part))
  if (parts.length !== 4 || parts.some(part => !Number.isFinite(part))) {
    return [0, 0, 1, 1]
  }
  const x = parts[0] ?? 0
  const y = parts[1] ?? 0
  const width = parts[2] ?? 0
  const height = parts[3] ?? 0
  if (width <= 0 || height <= 0) {
    return [0, 0, 1, 1]
  }
  return [x, y, width, height]
}

function parsePreserveAspectRatio(value: string | null): Pick<EdgeMarker, 'alignX' | 'alignY' | 'meet'> {
  if (!value || value === 'none') {
    return { alignX: 'min', alignY: 'min', meet: false }
  }
  const [align = 'xMidYMid'] = value.split(/\s+/)
  return {
    alignX: align.includes('xMax') ? 'max' : align.includes('xMid') ? 'mid' : 'min',
    alignY: align.includes('YMax') ? 'max' : align.includes('YMid') ? 'mid' : 'min',
    meet: !value.includes('slice'),
  }
}

function parsePaint(element: Element, property: 'fill' | 'stroke'): Paint {
  const raw = element.getAttribute(property)
  if (raw === 'context-stroke') {
    return 'context-stroke'
  }
  const computed = getComputedStyle(element).getPropertyValue(property)
  if (computed === 'context-stroke') {
    return 'context-stroke'
  }
  if (!computed || computed === 'none') {
    return null
  }
  if (raw?.includes('--likec4-background-color')) {
    // The host may define the variable; otherwise the browser falls back to
    // the inherited paint, which is exactly what `computed` contains.
    return computed === 'rgba(0, 0, 0, 0)' ? 'background' : computed
  }
  return computed
}

function resolvePaint(paint: Paint, edgeStroke: string, background: string): string | null {
  switch (paint) {
    case null:
      return null
    case 'context-stroke':
      return edgeStroke
    case 'background':
      return background
    default:
      return paint
  }
}

function parseMarker(element: SVGMarkerElement): EdgeMarker | null {
  const viewBox = parseViewBox(element.getAttribute('viewBox'))
  const markerWidth = Number.parseFloat(element.getAttribute('markerWidth') ?? '3')
  const markerHeight = Number.parseFloat(element.getAttribute('markerHeight') ?? '3')
  const refX = Number.parseFloat(element.getAttribute('refX') ?? '0')
  const refY = Number.parseFloat(element.getAttribute('refY') ?? '0')
  const markerUnits = element.getAttribute('markerUnits') === 'userSpaceOnUse' ? 'userSpaceOnUse' : 'strokeWidth'

  const children: MarkerChild[] = []
  for (const child of element.querySelectorAll<SVGElement>('path, circle, polyline, polygon')) {
    const computed = getComputedStyle(child)
    const fill = parsePaint(child, 'fill')
    const stroke = parsePaint(child, 'stroke')
    if (!fill && !stroke) {
      continue
    }
    const strokeWidth = Number.parseFloat(computed.strokeWidth) || 0
    const dash = parseDash(child.getAttribute('stroke-dasharray') ?? computed.strokeDasharray)
    const lineCap = (computed.strokeLinecap as CanvasLineCap) || 'butt'
    const lineJoin = (computed.strokeLinejoin as CanvasLineJoin) || 'miter'
    const tag = child.tagName.toLowerCase()
    if (tag === 'circle') {
      const circle = child as SVGCircleElement
      children.push({
        kind: 'circle',
        cx: Number.parseFloat(circle.getAttribute('cx') ?? '0'),
        cy: Number.parseFloat(circle.getAttribute('cy') ?? '0'),
        r: Number.parseFloat(circle.getAttribute('r') ?? '0'),
        fill,
        stroke,
        strokeWidth,
        dash,
        lineCap,
        lineJoin,
      })
    } else if (tag === 'polyline' || tag === 'polygon') {
      const points = parsePoints(child.getAttribute('points'))
      if (points.length < 4) {
        continue
      }
      children.push({
        kind: 'points',
        points,
        closed: tag === 'polygon',
        fill,
        stroke,
        strokeWidth,
        dash,
        lineCap,
        lineJoin,
      })
    } else {
      const path = child as SVGPathElement
      const d = path.getAttribute('d')
      if (!d) {
        continue
      }
      children.push({
        kind: 'path',
        path: new Path2D(d),
        fill,
        stroke,
        strokeWidth,
        dash,
        lineCap,
        lineJoin,
      })
    }
  }
  if (!children.length) {
    return null
  }
  return {
    viewBox,
    refX: Number.isFinite(refX) ? refX : 0,
    refY: Number.isFinite(refY) ? refY : 0,
    markerWidth: Number.isFinite(markerWidth) && markerWidth > 0 ? markerWidth : 3,
    markerHeight: Number.isFinite(markerHeight) && markerHeight > 0 ? markerHeight : 3,
    markerUnits,
    ...parsePreserveAspectRatio(element.getAttribute('preserveAspectRatio')),
    children,
  }
}

function getMarker(state: CachedEdgesState, id: string): EdgeMarker | null {
  if (state.markers.has(id)) {
    return state.markers.get(id) ?? null
  }
  const element = state.domNode.querySelector<SVGMarkerElement>(`#${CSS.escape(id)}`)
  const marker = element && typeof SVGMarkerElement !== 'undefined' && element instanceof SVGMarkerElement
    ? parseMarker(element)
    : null
  state.markers.set(id, marker)
  return marker
}

function getBackgroundColor(domNode: HTMLElement): string {
  const background = getComputedStyle(domNode).backgroundColor
  return !background || background === 'rgba(0, 0, 0, 0)' ? '#fff' : background
}

function resolveMarker(state: CachedEdgesState, url: string | null): EdgeMarker | null {
  const id = parseUrlId(url)
  return id ? getMarker(state, id) : null
}

function collectEdges(state: CachedEdgesState): CachedEdge[] {
  const result: CachedEdge[] = []
  const paths = state.domNode.querySelectorAll<SVGPathElement>(
    '.likec4-edge-container path.react-flow__edge-path',
  )
  for (const path of paths) {
    const computed = getComputedStyle(path)
    if (computed.display === 'none' || computed.visibility === 'hidden') {
      continue
    }
    const d = path.getAttribute('d')
    if (!d) {
      continue
    }
    // Transformed edge groups (sequence subflows) have their own coordinate
    // system; skip the optimization there instead of drawing them misaligned.
    const ctm = path.getCTM()
    if (
      ctm
      && (Math.abs(ctm.a - 1) > 1e-6 || Math.abs(ctm.b) > 1e-6 || Math.abs(ctm.c) > 1e-6
        || Math.abs(ctm.d - 1) > 1e-6 || Math.abs(ctm.e) > 1e-6 || Math.abs(ctm.f) > 1e-6)
    ) {
      return []
    }

    const stroke = computed.stroke
    if (!stroke || stroke === 'none') {
      continue
    }
    const width = Number.parseFloat(computed.strokeWidth) || 1
    const dash = parseDash(path.getAttribute('stroke-dasharray') ?? computed.strokeDasharray)
    const alpha = Number.parseFloat(computed.strokeOpacity)
    const opacity = Number.parseFloat(computed.opacity)
    const container = path.closest<SVGElement>('.likec4-edge-container')
    const containerOpacity = container ? Number.parseFloat(getComputedStyle(container).opacity) : 1
    const bbox = path.getBBox()
    const markerStart = resolveMarker(state, path.getAttribute('marker-start'))
    const markerEnd = resolveMarker(state, path.getAttribute('marker-end'))
    const length = path.getTotalLength()

    let start: CachedEdge['start'] = null
    if (markerStart && length > 0) {
      const point = path.getPointAtLength(0)
      const next = path.getPointAtLength(Math.min(1, length))
      start = {
        x: point.x,
        y: point.y,
        angle: Math.atan2(next.y - point.y, next.x - point.x) + Math.PI,
      }
    }

    let end: CachedEdge['end'] = null
    if (markerEnd && length > 0) {
      const point = path.getPointAtLength(length)
      const previous = path.getPointAtLength(Math.max(0, length - 1))
      end = {
        x: point.x,
        y: point.y,
        angle: Math.atan2(point.y - previous.y, point.x - previous.x),
      }
    }

    result.push({
      path: new Path2D(d),
      bbox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height },
      stroke,
      width,
      dash,
      alpha: Number.isFinite(alpha) ? alpha : 1,
      opacity: Number.isFinite(opacity) ? opacity * (Number.isFinite(containerOpacity) ? containerOpacity : 1) : 1,
      lineCap: (computed.strokeLinecap as CanvasLineCap) || 'butt',
      lineJoin: (computed.strokeLinejoin as CanvasLineJoin) || 'miter',
      markerStart,
      markerEnd,
      start,
      end,
    })
  }
  return result
}

function tracePoints(ctx: CanvasRenderingContext2D, points: number[], close: boolean) {
  ctx.beginPath()
  ctx.moveTo(points[0] ?? 0, points[1] ?? 0)
  for (let i = 2; i + 1 < points.length; i += 2) {
    ctx.lineTo(points[i]!, points[i + 1]!)
  }
  if (close) {
    ctx.closePath()
  }
}

function drawMarker(
  ctx: CanvasRenderingContext2D,
  marker: EdgeMarker,
  point: { x: number; y: number; angle: number },
  edgeStroke: string,
  background: string,
  edgeWidth: number,
  opacity: number,
) {
  const [vx, vy, vw, vh] = marker.viewBox
  const unit = marker.markerUnits === 'userSpaceOnUse' ? 1 : edgeWidth
  const markerW = marker.markerWidth * unit
  const markerH = marker.markerHeight * unit
  const scaleX = marker.meet ? Math.min(markerW / vw, markerH / vh) : markerW / vw
  const scaleY = marker.meet ? scaleX : markerH / vh
  const alignX = marker.alignX === 'mid'
    ? (markerW - vw * scaleX) / 2
    : marker.alignX === 'max'
    ? markerW - vw * scaleX
    : 0
  const alignY = marker.alignY === 'mid'
    ? (markerH - vh * scaleY) / 2
    : marker.alignY === 'max'
    ? markerH - vh * scaleY
    : 0
  const refX = alignX + (marker.refX - vx) * scaleX
  const refY = alignY + (marker.refY - vy) * scaleY

  ctx.save()
  ctx.globalAlpha = opacity
  ctx.translate(point.x, point.y)
  ctx.rotate(point.angle)
  ctx.translate(alignX - refX, alignY - refY)
  ctx.scale(scaleX, scaleY)
  ctx.translate(-vx, -vy)

  for (const child of marker.children) {
    const fill = resolvePaint(child.fill, edgeStroke, background)
    const stroke = resolvePaint(child.stroke, edgeStroke, background)
    if (child.kind === 'path') {
      if (fill) {
        ctx.fillStyle = fill
        ctx.fill(child.path)
      }
      if (stroke && child.strokeWidth > 0) {
        ctx.strokeStyle = stroke
        ctx.lineWidth = child.strokeWidth
        ctx.lineCap = child.lineCap
        ctx.lineJoin = child.lineJoin
        ctx.setLineDash(child.dash)
        ctx.stroke(child.path)
        ctx.setLineDash([])
      }
    } else if (child.kind === 'circle') {
      ctx.beginPath()
      ctx.arc(child.cx, child.cy, child.r, 0, Math.PI * 2)
      if (fill) {
        ctx.fillStyle = fill
        ctx.fill()
      }
      if (stroke && child.strokeWidth > 0) {
        ctx.strokeStyle = stroke
        ctx.lineWidth = child.strokeWidth
        ctx.lineCap = child.lineCap
        ctx.lineJoin = child.lineJoin
        ctx.setLineDash(child.dash)
        ctx.stroke()
        ctx.setLineDash([])
      }
    } else {
      if (fill) {
        tracePoints(ctx, child.points, true)
        ctx.fillStyle = fill
        ctx.fill()
      }
      if (stroke && child.strokeWidth > 0) {
        tracePoints(ctx, child.points, child.closed)
        ctx.strokeStyle = stroke
        ctx.lineWidth = child.strokeWidth
        ctx.lineCap = child.lineCap
        ctx.lineJoin = child.lineJoin
        ctx.setLineDash(child.dash)
        ctx.stroke()
        ctx.setLineDash([])
      }
    }
  }
  ctx.restore()
}

function drawEdges(ctx: CanvasRenderingContext2D, state: CachedEdgesState, viewport: Viewport) {
  const { dpr } = state
  const scale = viewport.zoom
  ctx.setTransform(
    scale * dpr,
    0,
    0,
    scale * dpr,
    (viewport.x + MARGIN) * dpr,
    (viewport.y + MARGIN) * dpr,
  )
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const edge of state.data) {
    const x = edge.bbox.x * scale + viewport.x + MARGIN
    const y = edge.bbox.y * scale + viewport.y + MARGIN
    const width = edge.bbox.width * scale
    const height = edge.bbox.height * scale
    if (x + width < -32 || y + height < -32 || x > state.cssW + 32 || y > state.cssH + 32) {
      continue
    }
    ctx.globalAlpha = edge.opacity * edge.alpha
    ctx.strokeStyle = edge.stroke
    ctx.lineWidth = edge.width
    ctx.lineCap = edge.lineCap
    ctx.lineJoin = edge.lineJoin
    ctx.setLineDash(edge.dash)
    ctx.stroke(edge.path)
    ctx.setLineDash([])
    if (edge.markerStart && edge.start) {
      drawMarker(
        ctx,
        edge.markerStart,
        edge.start,
        edge.stroke,
        state.background,
        edge.width,
        edge.opacity * edge.alpha,
      )
    }
    if (edge.markerEnd && edge.end) {
      drawMarker(
        ctx,
        edge.markerEnd,
        edge.end,
        edge.stroke,
        state.background,
        edge.width,
        edge.opacity * edge.alpha,
      )
    }
  }
  ctx.globalAlpha = 1
  ctx.setLineDash([])
}

function drawAt(state: CachedEdgesState, viewport: Viewport) {
  const { canvas, ctx } = state
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  drawEdges(ctx, state, viewport)
  state.cache = { ...viewport }
}

function setCanvasTransform(state: CachedEdgesState, viewport: Viewport) {
  const cache = state.cache
  if (!cache) {
    return
  }
  const scale = viewport.zoom / cache.zoom
  const x = viewport.x + MARGIN - scale * (cache.x + MARGIN)
  const y = viewport.y + MARGIN - scale * (cache.y + MARGIN)
  state.canvas.style.transformOrigin = '0 0'
  state.canvas.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
}

function ensureSpare(state: CachedEdgesState) {
  if (state.spare) {
    return
  }
  const spare = document.createElement('canvas')
  spare.width = state.canvas.width
  spare.height = state.canvas.height
  state.spare = spare
  state.spareCtx = spare.getContext('2d')
}

function rebase(state: CachedEdgesState, viewport: Viewport) {
  const cache = state.cache
  if (!cache) {
    return
  }
  if (Math.abs(viewport.zoom - cache.zoom) > 0.0001) {
    drawAt(state, viewport)
    return
  }
  const { canvas, ctx, dpr } = state
  const width = canvas.width
  const height = canvas.height
  const shiftX = Math.round((viewport.x - cache.x) * dpr)
  const shiftY = Math.round((viewport.y - cache.y) * dpr)
  if (Math.abs(shiftX) > width * 0.6 || Math.abs(shiftY) > height * 0.6) {
    drawAt(state, viewport)
    return
  }
  if (shiftX === 0 && shiftY === 0) {
    state.cache = { ...viewport }
    canvas.style.transform = 'none'
    return
  }

  ensureSpare(state)
  const spare = state.spare
  const spareCtx = state.spareCtx
  if (!spare || !spareCtx) {
    drawAt(state, viewport)
    return
  }
  spareCtx.setTransform(1, 0, 0, 1, 0, 0)
  spareCtx.clearRect(0, 0, width, height)
  spareCtx.drawImage(canvas, shiftX, shiftY)

  const nextX = cache.x + shiftX / dpr
  const nextY = cache.y + shiftY / dpr

  spareCtx.save()
  spareCtx.beginPath()
  if (shiftX > 0) {
    spareCtx.rect(0, 0, shiftX, height)
  } else if (shiftX < 0) {
    spareCtx.rect(width + shiftX, 0, -shiftX, height)
  }
  if (shiftY > 0) {
    spareCtx.rect(0, 0, width, shiftY)
  } else if (shiftY < 0) {
    spareCtx.rect(0, height + shiftY, width, -shiftY)
  }
  spareCtx.clip()
  drawEdges(spareCtx, state, { x: nextX, y: nextY, zoom: viewport.zoom })
  spareCtx.restore()

  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(spare, 0, 0)

  state.cache = { x: nextX, y: nextY, zoom: viewport.zoom }
  canvas.style.transform = `translate(${viewport.x - nextX}px, ${viewport.y - nextY}px)`
}

function ensureSize(state: CachedEdgesState): boolean {
  const rect = state.pane.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    return false
  }
  const cssW = rect.width + MARGIN * 2
  const cssH = rect.height + MARGIN * 2
  const maxDpr = Math.sqrt(MAX_CANVAS_PIXELS / (cssW * cssH))
  const dpr = Math.max(0.75, Math.min(window.devicePixelRatio || 1, maxDpr))
  if (cssW === state.cssW && cssH === state.cssH && dpr === state.dpr) {
    return true
  }
  state.cssW = cssW
  state.cssH = cssH
  state.dpr = dpr
  const width = Math.round(cssW * dpr)
  const height = Math.round(cssH * dpr)
  state.canvas.width = width
  state.canvas.height = height
  state.canvas.style.width = `${cssW}px`
  state.canvas.style.height = `${cssH}px`
  if (state.spare) {
    state.spare.width = width
    state.spare.height = height
  }
  state.cache = null
  return true
}

function start(state: CachedEdgesState, viewport: Viewport, force = false) {
  if (state.active) {
    if (state.stopTimer !== undefined) {
      clearTimeout(state.stopTimer)
      state.stopTimer = undefined
    }
    return
  }
  if (!state.armed && !force) {
    return
  }
  if (state.stopTimer !== undefined) {
    clearTimeout(state.stopTimer)
    state.stopTimer = undefined
  }
  state.background = getBackgroundColor(state.domNode)
  state.armed = false
  if (state.armTimer !== undefined) {
    clearTimeout(state.armTimer)
    state.armTimer = undefined
  }
  if (!ensureSize(state)) {
    return
  }
  const data = collectEdges(state)
  if (!data.length) {
    return
  }
  state.data = data
  state.cache = { ...viewport }
  drawAt(state, viewport)
  state.previousEdgesVisibility = state.edgesRoot.style.visibility
  state.edgesRoot.style.visibility = 'hidden'
  state.canvas.style.transform = 'none'
  state.canvas.style.visibility = 'visible'
  state.active = true
}

function move(state: CachedEdgesState, viewport: Viewport) {
  const cache = state.cache
  if (!cache) {
    return
  }
  const sameZoom = Math.abs(viewport.zoom - cache.zoom) < 0.0001
  const movedX = Math.abs(viewport.x - cache.x)
  const movedY = Math.abs(viewport.y - cache.y)
  if (sameZoom && (movedX > REBASE_THRESHOLD || movedY > REBASE_THRESHOLD)) {
    rebase(state, viewport)
    return
  }
  setCanvasTransform(state, viewport)
}

function stop(state: CachedEdgesState) {
  state.active = false
  state.armed = false
  if (state.armTimer !== undefined) {
    clearTimeout(state.armTimer)
    state.armTimer = undefined
  }
  if (state.stopTimer !== undefined) {
    clearTimeout(state.stopTimer)
    state.stopTimer = undefined
  }
  state.canvas.style.visibility = 'hidden'
  state.canvas.style.transform = 'none'
  state.edgesRoot.style.visibility = state.previousEdgesVisibility
  state.data = []
  state.cache = null
  state.markers.clear()
  state.spare = null
  state.spareCtx = null
}

function createState(domNode: HTMLElement, getViewport: () => Viewport): CachedEdgesState | null {
  if (typeof Path2D === 'undefined') {
    return null
  }
  const pane = domNode.querySelector<HTMLElement>('.react-flow__pane')
  const viewport = domNode.querySelector<HTMLElement>('.react-flow__viewport')
  const edgesRoot = domNode.querySelector<HTMLElement>('.react-flow__edges')
  if (!pane || !viewport || !edgesRoot) {
    return null
  }
  const canvas = document.createElement('canvas')
  canvas.style.cssText =
    `position:absolute;left:${-MARGIN}px;top:${-MARGIN}px;pointer-events:none;z-index:2;visibility:hidden;will-change:transform;`
  if (viewport.parentElement === pane) {
    pane.insertBefore(canvas, viewport)
  } else {
    pane.appendChild(canvas)
  }

  const state: CachedEdgesState = {
    domNode,
    pane,
    viewport,
    edgesRoot,
    getViewport,
    canvas,
    ctx: canvas.getContext('2d')!,
    spare: null,
    spareCtx: null,
    cssW: 0,
    cssH: 0,
    dpr: 1,
    background: getBackgroundColor(domNode),
    cache: null,
    data: [],
    markers: new Map(),
    active: false,
    armed: false,
    armTimer: undefined,
    stopTimer: undefined,
    previousEdgesVisibility: '',
    onPointerDown: () => {
      state.armed = true
      if (state.armTimer !== undefined) {
        clearTimeout(state.armTimer)
      }
      state.armTimer = window.setTimeout(() => {
        state.armed = false
        state.armTimer = undefined
      }, 1500)
    },
    onWheel: () => {
      state.armed = true
      if (state.stopTimer !== undefined) {
        clearTimeout(state.stopTimer)
        state.stopTimer = undefined
      }
      if (!state.active) {
        // Wheel zoom is often a one-frame change: snapshot before React Flow
        // applies it, otherwise onStart/onEnd arrive too late to help.
        start(state, state.getViewport(), true)
      }
      if (state.stopTimer !== undefined) {
        clearTimeout(state.stopTimer)
      }
      // Fallback for wheel events that do not change the viewport (e.g. at
      // max zoom), so the canvas cannot stay on top of the SVG.
      state.stopTimer = window.setTimeout(() => {
        state.stopTimer = undefined
        if (state.active) {
          stop(state)
        }
      }, 300)
      if (state.armTimer !== undefined) {
        clearTimeout(state.armTimer)
      }
      state.armTimer = window.setTimeout(() => {
        state.armed = false
        state.armTimer = undefined
      }, 1500)
    },
  }
  if (!state.ctx) {
    canvas.remove()
    return null
  }
  ensureSize(state)
  pane.addEventListener('pointerdown', state.onPointerDown, true)
  pane.addEventListener('wheel', state.onWheel, { capture: true, passive: true })
  return state
}

function destroy(state: CachedEdgesState) {
  state.pane.removeEventListener('pointerdown', state.onPointerDown, true)
  state.pane.removeEventListener('wheel', state.onWheel, { capture: true })
  if (state.armTimer !== undefined) {
    clearTimeout(state.armTimer)
  }
  if (state.stopTimer !== undefined) {
    clearTimeout(state.stopTimer)
  }
  if (state.active) {
    state.edgesRoot.style.visibility = state.previousEdgesVisibility
  }
  state.canvas.remove()
  state.spare = null
  state.spareCtx = null
  state.data = []
  state.markers.clear()
}

export type CachedEdgesLayerProps = {
  /**
   * Force the cached-edge layer on or off. By default it is enabled only on
   * WebKit engines, where dashed SVG edges are expensive to re-rasterize.
   */
  enabled?: boolean | undefined
}

/**
 * Renders relationship edges to a canvas during viewport interaction and
 * restores the live SVG when the viewport settles.
 */
export function CachedEdgesLayer({ enabled }: CachedEdgesLayerProps) {
  const domNode = useStore(state => state.domNode)
  const store = useStoreApi()
  const stateRef = useRef<CachedEdgesState | null>(null)

  useEffect(() => {
    if (!domNode) {
      return
    }
    if (enabled === false || (enabled === undefined && !isWebKitEngine())) {
      return
    }
    const state = createState(domNode, () => {
      const [x, y, zoom] = store.getState().transform
      return { x, y, zoom }
    })
    if (!state) {
      return
    }
    stateRef.current = state
    return () => {
      if (stateRef.current === state) {
        stateRef.current = null
      }
      destroy(state)
    }
  }, [domNode, enabled, store])

  useOnViewportChange({
    onStart: viewport => {
      const state = stateRef.current
      if (state) {
        start(state, viewport)
      }
    },
    onChange: viewport => {
      const state = stateRef.current
      if (state?.active) {
        move(state, viewport)
      }
    },
    onEnd: () => {
      const state = stateRef.current
      if (state?.active && state.stopTimer === undefined) {
        // Keep the snapshot for one more frame: a single wheel zoom can fire
        // onStart/onEnd in the same tick, before the zoomed SVG is painted.
        state.stopTimer = window.setTimeout(() => {
          state.stopTimer = undefined
          if (state.active) {
            stop(state)
          }
        }, 140)
      }
    },
  })

  return null
}

import { formatReplyPreviewCompact } from '../mainview/replyPreview.js'
import type { MindNode, MindTree, NodeStatus } from './types.ts'

export interface LayoutNode {
  id: string
  node: MindNode
  depth: number
  x: number
  y: number
  width: number
  height: number
}

export interface LayoutEdge {
  id: string
  fromId: string
  toId: string
  childStatus: NodeStatus
  x1: number
  y1: number
  x2: number
  y2: number
  path: string
}

export interface TreeLayout {
  nodes: LayoutNode[]
  edges: LayoutEdge[]
  bounds: {
    minX: number
    minY: number
    maxX: number
    maxY: number
    width: number
    height: number
  }
}

export interface LayoutOptions {
  nodeWidth?: number
  rootWidth?: number
  hGap?: number
  vGap?: number
  padding?: number
}

const DEFAULT_NODE_WIDTH = 212
const DEFAULT_ROOT_WIDTH = 224
const DEFAULT_H_GAP = 64
const DEFAULT_V_GAP = 18
const DEFAULT_PADDING = 32

export function estimateNodeHeight(node: MindNode): number {
  let height = 82
  if (node.title.length > 13) height += 22

  // Reserve space for queued ETA/reason banner or timeout fallback warning banner
  if (node.status === 'queued') {
    const hasEta = typeof node.queueMeta?.nextRunAt === 'number' && node.queueMeta.nextRunAt > 0
    const reasonLen = node.queueMeta?.reason?.trim().length ?? 0
    if (hasEta && reasonLen > 16) height += 58
    else if (hasEta && reasonLen > 0) height += 46
    else if (reasonLen > 16) height += 46
    else height += 34
  } else if (node.status === 'waiting' && node.queueMeta?.timedOut) {
    height += 36
  } else if (node.status === 'waiting' && (node.projectNeedsInput || node.sessionDisconnected)) {
    height += 32
  } else if (node.sessionDisconnected) {
    height += 30
  }

  const trimmedConclusion = node.conclusion.trim()
  if (trimmedConclusion) {
    const lineCount = trimmedConclusion.split('\n').filter((l) => l.trim()).length
    height += lineCount >= 2 ? 56 : 44
  } else if (node.status === 'rejected' && node.rejectReason.trim()) height += 44
  else if (node.status === 'waiting' && node.lastSaid?.trim()) {
    const previewLines = formatReplyPreviewCompact(node.lastSaid, { maxLines: 3 })
      .split('\n')
      .filter((l) => l.trim()).length
    height += previewLines >= 2 ? 56 : 44
  }
  if (node.botName || node.chatId || node.projectSession) height += 26
  const maxHeight =
    node.status === 'queued' ||
    (node.status === 'waiting' &&
      (node.queueMeta?.timedOut || node.projectNeedsInput || node.sessionDisconnected)) ||
    node.sessionDisconnected
      ? 236
      : 196
  return Math.max(94, Math.min(height, maxHeight))
}

/**
 * Pure left-to-right hierarchical tree layout with guaranteed zero vertical overlap
 * and mathematically aligned SVG cubic Bezier paths anchored to card left/right midpoints.
 */
export function computeMindMapLayout(tree: MindTree, opts: LayoutOptions = {}): TreeLayout {
  const nodeWidth = opts.nodeWidth ?? DEFAULT_NODE_WIDTH
  const rootWidth = opts.rootWidth ?? DEFAULT_ROOT_WIDTH
  const hGap = opts.hGap ?? DEFAULT_H_GAP
  const vGap = opts.vGap ?? DEFAULT_V_GAP
  const padding = opts.padding ?? DEFAULT_PADDING

  const root = tree.nodes[tree.rootId]
  if (!root) {
    return {
      nodes: [],
      edges: [],
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
    }
  }

  const heights = new Map<string, number>()
  const subtreeHeights = new Map<string, number>()
  const visited = new Set<string>()

  function measure(id: string): number {
    if (visited.has(id)) return 0
    visited.add(id)
    const node = tree.nodes[id]
    if (!node) return 0
    const ownH = estimateNodeHeight(node)
    heights.set(id, ownH)

    const validChildren = node.childrenOrder.filter((cid) => Boolean(tree.nodes[cid]))
    if (validChildren.length === 0) {
      subtreeHeights.set(id, ownH)
      return ownH
    }

    let totalChildrenH = 0
    for (let i = 0; i < validChildren.length; i += 1) {
      totalChildrenH += measure(validChildren[i])
      if (i > 0) totalChildrenH += vGap
    }
    const subH = Math.max(ownH, totalChildrenH)
    subtreeHeights.set(id, subH)
    return subH
  }

  measure(tree.rootId)

  const placed = new Map<string, LayoutNode>()
  const nodes: LayoutNode[] = []
  const edges: LayoutEdge[] = []

  function depthX(depth: number): number {
    if (depth === 0) return padding
    return padding + rootWidth + hGap + (depth - 1) * (nodeWidth + hGap)
  }

  const placedIds = new Set<string>()

  function place(id: string, depth: number, topY: number): void {
    if (placedIds.has(id)) return
    placedIds.add(id)
    const node = tree.nodes[id]
    if (!node) return

    const ownH = heights.get(id) ?? 84
    const subH = subtreeHeights.get(id) ?? ownH
    const width = depth === 0 ? rootWidth : nodeWidth
    const x = depthX(depth)

    const validChildren = node.childrenOrder.filter((cid) => Boolean(tree.nodes[cid]))
    let y = topY + (subH - ownH) / 2

    if (validChildren.length > 0) {
      let totalChildrenH = 0
      for (let i = 0; i < validChildren.length; i += 1) {
        totalChildrenH += subtreeHeights.get(validChildren[i]) ?? 84
        if (i > 0) totalChildrenH += vGap
      }
      let cursorY = topY + (subH - totalChildrenH) / 2
      for (const cid of validChildren) {
        const cSubH = subtreeHeights.get(cid) ?? 84
        place(cid, depth + 1, cursorY)
        cursorY += cSubH + vGap
      }

      // Vertically center parent across first & last child card midpoints
      const firstChild = placed.get(validChildren[0])
      const lastChild = placed.get(validChildren[validChildren.length - 1])
      if (firstChild && lastChild) {
        const midSpan = (firstChild.y + firstChild.height / 2 + lastChild.y + lastChild.height / 2) / 2
        y = Math.max(topY, midSpan - ownH / 2)
      }
    }

    const layoutNode: LayoutNode = {
      id,
      node,
      depth,
      x: Math.round(x),
      y: Math.round(y),
      width,
      height: ownH
    }
    placed.set(id, layoutNode)
    nodes.push(layoutNode)
  }

  place(tree.rootId, 0, padding)

  // Build cubic Bezier edges cleanly anchored to parent right-mid -> child left-mid
  for (const layoutNode of nodes) {
    for (const cid of layoutNode.node.childrenOrder) {
      const child = placed.get(cid)
      if (!child) continue
      const x1 = layoutNode.x + layoutNode.width
      const y1 = Math.round(layoutNode.y + layoutNode.height / 2)
      const x2 = child.x
      const y2 = Math.round(child.y + child.height / 2)
      const dx = Math.max(24, Math.round((x2 - x1) * 0.52))
      const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      edges.push({
        id: `${layoutNode.id}->${child.id}`,
        fromId: layoutNode.id,
        toId: child.id,
        childStatus: child.node.status,
        x1,
        y1,
        x2,
        y2,
        path
      })
    }
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + n.width)
    maxY = Math.max(maxY, n.y + n.height)
  }

  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 0
    maxY = 0
  }

  return {
    nodes,
    edges,
    bounds: {
      minX: Math.max(0, minX - padding),
      minY: Math.max(0, minY - padding),
      maxX: maxX + padding,
      maxY: maxY + padding,
      width: maxX - minX + padding * 2,
      height: maxY - minY + padding * 2
    }
  }
}

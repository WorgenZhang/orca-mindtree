import {
  cleanAssistantMessageForDistill,
  expandInlineMarkdownBoundaries,
  extractLabeledDistillLine,
  filterDistillMessages,
  formatDistilledEntries,
  inferSectionLabelHint,
  isNearDuplicateSentence,
  isNoisyDistillSentence,
  isSupersededHistoricalEntry,
  MAX_FRESH_DISTILL_CHARS,
  MAX_MERGED_DISTILL_BODY_CHARS,
  MAX_MERGED_DISTILL_CHARS,
  MAX_SINGLE_NODE_DISTILL_SENTENCES,
  mergeDistilledConclusions,
  parseHistoricalDistillEntries,
  resolveDescendantScopeLabels,
  type DistilledEntry,
  type DistillLineageContext
} from './distill.ts'
import type {
  BranchNodeRole,
  ChatHistoryMessage,
  NodeRole,
  ParentOptionCandidate,
  SplitCandidate
} from './types.ts'

const DECISION_KEYWORDS =
  /(对比|选型|方案|权衡|还是|取舍|vs\.?|versus|决策|拍板|定方案|架构|存储|接口|协议|策略|模式|部署|成本|风险)/i
const EXPLORE_KEYWORDS =
  /(原理|为什么|如何|怎么|确认|核实|调研|排查|机制|细节|边界|现状|问明白|\?|？)/i
const IMPLEMENT_KEYWORDS =
  /(实现|开发|改动|修改|重构|修复|修\s*bug|bug|落地|编写|新增功能|接入|改功能|改代码|补测|单测)/i

function cleanMarkdownInline(raw: string): string {
  return raw
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*•·]\s+/, '')
    .replace(/^\d+[.)、]\s+/, '')
    .replace(/^[一二三四五六七八九十]+[、.]\s*/, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function inferRole(text: string): BranchNodeRole {
  if (DECISION_KEYWORDS.test(text)) return 'decision'
  if (EXPLORE_KEYWORDS.test(text)) return 'explore'
  if (IMPLEMENT_KEYWORDS.test(text)) return 'implement'
  return 'decision'
}

/**
 * Deterministic local structured extractor for "✨ 拆出第一层叉" when silent AI inference
 * is disabled, unavailable, or times out. Zero external calls, zero pollution of Bot chats.
 */
export function extractSplitCandidatesHeuristic(
  sourceText: string,
  rootTitle: string
): SplitCandidate[] {
  const candidates: SplitCandidate[] = []
  const seen = new Set<string>()

  const pushCandidate = (titleRaw: string, detailRaw?: string): void => {
    const cleaned = cleanMarkdownInline(titleRaw).replace(/[：:。；;]+$/, '').trim()
    if (cleaned.length < 3) return
    const shortTitle = cleaned.length > 28 ? `${cleaned.slice(0, 27)}…` : cleaned
    const key = shortTitle.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)

    const combined = `${cleaned} ${detailRaw ?? ''}`
    const role = inferRole(combined)
    const prompt = detailRaw && detailRaw.trim().length > 6
      ? cleanMarkdownInline(detailRaw).slice(0, 140)
      : role === 'decision'
        ? `围绕「${shortTitle}」列出可行方案方向、对比优劣并给出推荐。`
        : role === 'implement'
          ? `按已定方向推进「${shortTitle}」的代码改动与验证，并汇报落地结果。`
          : `把「${shortTitle}」的现状、原因与底层边界查清楚，暂不动手改代码。`

    candidates.push({ title: shortTitle, role, prompt })
  }

  const normalized = sourceText.replace(/\r\n/g, '\n').trim()
  if (normalized) {
    const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean)

    // Pass 1: Markdown headings, numbered items, bulleted bold items
    for (const line of lines) {
      if (/^---+$/.test(line)) continue
      const isHeading = /^#{1,4}\s+/.test(line)
      const isList = /^([-*•]|\d+[.)、]|[一二三四五六七八九十]+[、.])\s+/.test(line)
      const boldLead = line.match(/^(?:[-*•\d.)、\s]*)?\*\*([^*]{2,36})\*\*[：:\s—-]*(.*)$/)

      if (boldLead) {
        pushCandidate(boldLead[1], boldLead[2])
      } else if (isHeading) {
        const text = cleanMarkdownInline(line)
        if (!/^(总结|结论|概述|简介|背景|下一步|说明)$/.test(text)) {
          pushCandidate(text)
        }
      } else if (isList) {
        const stripped = cleanMarkdownInline(line)
        const colonIdx = stripped.search(/[：:]/)
        if (colonIdx > 2 && colonIdx < 28) {
          pushCandidate(stripped.slice(0, colonIdx), stripped.slice(colonIdx + 1))
        } else {
          pushCandidate(stripped)
        }
      }
      if (candidates.length >= 6) break
    }

    // Pass 2: If text is plain prose without bullets/headings, split by sentences / question marks
    if (candidates.length < 2) {
      const sentences = normalized
        .split(/[。！？!?\n；;]+/)
        .map((s) => cleanMarkdownInline(s))
        .filter((s) => s.length >= 6)
      for (const sentence of sentences) {
        if (
          DECISION_KEYWORDS.test(sentence) ||
          EXPLORE_KEYWORDS.test(sentence) ||
          IMPLEMENT_KEYWORDS.test(sentence)
        ) {
          pushCandidate(sentence)
        }
        if (candidates.length >= 5) break
      }
      if (candidates.length < 2) {
        for (const sentence of sentences.slice(0, 4)) {
          pushCandidate(sentence)
        }
      }
    }
  }

  // Pass 3: Guaranteed helpful starter branches if text was empty or too short
  if (candidates.length === 0) {
    const topic = rootTitle.trim() || '当前方案'
    return [
      {
        title: '关键技术原理与现状摸底',
        role: 'explore',
        prompt: `梳理「${topic}」涉及的核心机制、现有约束与容易踩坑的边界条件，暂不动手改代码。`
      },
      {
        title: `${topic}核心方案选型`,
        role: 'decision',
        prompt: `针对「${topic}」列出 2～3 个主流可行方向并对比优缺点、成本与推荐。`
      },
      {
        title: `${topic}核心改动落地与验证`,
        role: 'implement',
        prompt: `待方向确定后，直接推进「${topic}」最小可用版本的代码改动、自测验证并汇报结果。`
      }
    ]
  }

  return candidates.slice(0, 6)
}

const MAX_PARENT_OPTIONS = 6

const NON_OPTION_SECTION_RE =
  /^(?:(?:核心|主要|总体|综合|最终|潜在|其他|前置|已有)?(?:总结|结论|定论|推荐|明确推荐|综合推荐|推荐理由|推荐建议|概述|简介|背景|现状|前置背景|前提|约束|下一步|后续|后续计划|后续建议|待办|风险|风险提示|风险与盲区|风险与没查到的|注意点|留意|注意事项|优缺点汇总|对比总结|方案对比|说明|补充|参考|附录|核心取舍|隐性(?:设计)?决策(?:清单)?|现状核查|改动清单|验证证据))(?:[：:（(].*)?$/

const OPTION_SUB_ATTRIBUTE_RE =
  /^(?:优点|缺点|独特优势|优势|劣势|利弊|适用前提|适用场景|改造成本|风险与改造成本|风险|代价|依据|做什么|完整交互流程|交互流程|流程|原理|步骤|结果|建议|结论|注意|留意|备注)$/

const EXPLICIT_OPTION_MARKER_RE =
  /^(?:(?:方案|选项|方向|思路|路径|策略|候选|备选|模式|路线|做法|提议|建议)\s*(?:[A-Za-z](?![a-z]{2})|\d{1,2}|[一二三四五六七八九十]{1,2})|(?:Option|Plan|Approach|Direction)\s*(?:[A-Za-z]|\d{1,2}))(?:[（(][^）)]{1,14}[)）])?(?:\s*[：:·—\-]|\s|$)/i

function isNonOptionHeadingOrTitle(cleaned: string): boolean {
  const s = cleaned.replace(/[：:。；;？?]+$/, '').trim()
  if (s.length < 2) return true
  if (NON_OPTION_SECTION_RE.test(s)) return true
  if (OPTION_SUB_ATTRIBUTE_RE.test(s)) return true
  return false
}

function formatOptionTitle(raw: string): string {
  const cleaned = cleanMarkdownInline(raw).replace(/[：:。；;]+$/, '').trim()
  if (cleaned.length <= 24) return cleaned
  return `${cleaned.slice(0, 23).trimEnd()}…`
}

function compactOptionSummary(parts: readonly string[]): string {
  const joined = parts
    .map((p) => cleanMarkdownInline(p))
    .filter((p) => p.length >= 2)
    .join('；')
    .replace(/[；;]{2,}/g, '；')
    .trim()
  if (joined.length <= 130) return joined
  return `${joined.slice(0, 129).trimEnd()}…`
}

/**
 * Dedicated local structured extractor for "✨ 按父节点选项拆多个".
 * Strictly extracts parallel candidate options/approaches proposed in a parent node's reply
 * while excluding non-option sections (总结/风险/下一步/前置背景).
 * NEVER fabricates placeholder options when the text has no clear options.
 */
export function extractParentOptionsHeuristic(sourceText: string): ParentOptionCandidate[] {
  const cleanedSource = cleanAssistantMessageForDistill(sourceText)
  const normalized = (cleanedSource || sourceText).replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  const rawLines = normalized.split('\n')

  interface RawOptionDraft {
    title: string
    summaryParts: string[]
  }

  const finalizeDrafts = (drafts: readonly RawOptionDraft[]): ParentOptionCandidate[] => {
    const out: ParentOptionCandidate[] = []
    const seen = new Set<string>()
    for (const draft of drafts) {
      const title = formatOptionTitle(draft.title)
      if (isNonOptionHeadingOrTitle(title)) continue
      const key = title.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const summary = compactOptionSummary(draft.summaryParts)
      out.push({
        title,
        summary,
        suggestedRole: 'decision'
      })
      if (out.length >= MAX_PARENT_OPTIONS) break
    }
    return out
  }

  // Pass 1: Explicit parallel option markers (方案A/B、选项1/2、方向一/二、Option A/B...)
  const explicitDrafts: RawOptionDraft[] = []
  let activeExplicit: RawOptionDraft | null = null
  let activeExplicitHeadingLevel = 0

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^---+$/.test(trimmed) || /^```/.test(trimmed)) {
      activeExplicit = null
      activeExplicitHeadingLevel = 0
      continue
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/)
    const isList = /^([-*•·]|\d{1,2}[.)、]|[一二三四五六七八九十]{1,2}[、.])\s+/.test(trimmed)
    const stripped = cleanMarkdownInline(trimmed)

    if (headingMatch) {
      const level = headingMatch[1].length
      const headingClean = cleanMarkdownInline(headingMatch[2])
      if (EXPLICIT_OPTION_MARKER_RE.test(headingClean)) {
        const splitIdx = headingClean.search(/[：:]/)
        const hasLongAfterColon = splitIdx > 0 && headingClean.length - splitIdx > 22
        const draft: RawOptionDraft = {
          title: hasLongAfterColon ? headingClean.slice(0, splitIdx).trim() : headingClean,
          summaryParts: hasLongAfterColon ? [headingClean.slice(splitIdx + 1).trim()] : []
        }
        explicitDrafts.push(draft)
        activeExplicit = draft
        activeExplicitHeadingLevel = level
        continue
      }
      if (
        isNonOptionHeadingOrTitle(headingClean) ||
        (activeExplicitHeadingLevel > 0 && level <= activeExplicitHeadingLevel)
      ) {
        activeExplicit = null
        activeExplicitHeadingLevel = 0
      }
      continue
    }

    const boldLead = trimmed.match(/^(?:[-*•·\d.)、\s]*)?\*\*([^*]{2,42})\*\*[：:\s—-]*(.*)$/)
    const leadCandidate = boldLead ? cleanMarkdownInline(boldLead[1]) : stripped
    const isTopLevelList = /^(\s{0,1})([-*•·]|\d{1,2}[.)、]|[一二三四五六七八九十]{1,2}[、.])\s+/.test(rawLine)

    if (EXPLICIT_OPTION_MARKER_RE.test(leadCandidate)) {
      let titlePart = leadCandidate
      let detailPart = boldLead ? boldLead[2].trim() : ''
      if (!boldLead) {
        const colonIdx = stripped.search(/[：:]/)
        if (colonIdx > 1 && colonIdx < 32) {
          const after = stripped.slice(colonIdx + 1).trim()
          if (after.length > 18) {
            titlePart = stripped.slice(0, colonIdx).trim()
            detailPart = after
          } else {
            titlePart = stripped
          }
        }
      }
      const draft: RawOptionDraft = {
        title: titlePart,
        summaryParts: detailPart ? [detailPart] : []
      }
      explicitDrafts.push(draft)
      activeExplicit = draft
      activeExplicitHeadingLevel = 0
      continue
    }

    if (activeExplicit && activeExplicit.summaryParts.length < 3) {
      // Stop collecting summary when hitting another top-level numbered/meta section
      if (isTopLevelList && !/^\s{2,}/.test(rawLine) && activeExplicitHeadingLevel === 0) {
        const subHead = boldLead ? cleanMarkdownInline(boldLead[1]) : ''
        if (!OPTION_SUB_ATTRIBUTE_RE.test(subHead) && !isList) {
          activeExplicit = null
          continue
        }
      }
      if (!isNonOptionHeadingOrTitle(stripped) && stripped.length >= 4) {
        activeExplicit.summaryParts.push(stripped)
      }
    }
  }

  const explicitOptions = finalizeDrafts(explicitDrafts)
  if (explicitOptions.length >= 2) {
    return explicitOptions
  }

  // Pass 2: Structured parallel headings or top-level numbered/bold list items outside excluded sections
  const headingBuckets = new Map<number, RawOptionDraft[]>()
  const listDrafts: RawOptionDraft[] = []
  let excludedSectionLevel = 0
  let currentHeadingDraft: RawOptionDraft | null = null
  let currentHeadingLevel = 0

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^---+$/.test(trimmed) || /^```/.test(trimmed)) {
      currentHeadingDraft = null
      continue
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      const headingClean = cleanMarkdownInline(headingMatch[2])
      if (excludedSectionLevel > 0 && level <= excludedSectionLevel) {
        excludedSectionLevel = 0
      }
      if (isNonOptionHeadingOrTitle(headingClean)) {
        excludedSectionLevel = level
        currentHeadingDraft = null
        currentHeadingLevel = 0
        continue
      }
      if (excludedSectionLevel > 0) {
        currentHeadingDraft = null
        continue
      }
      const draft: RawOptionDraft = { title: headingClean, summaryParts: [] }
      const bucket = headingBuckets.get(level) ?? []
      bucket.push(draft)
      headingBuckets.set(level, bucket)
      currentHeadingDraft = draft
      currentHeadingLevel = level
      continue
    }

    if (excludedSectionLevel > 0) continue

    const isIndentedSubItem = /^\s{2,}[-*•·]/.test(rawLine)
    const isTopLevelNumbered = /^\s{0,1}(?:\d{1,2}[.)、]|[一二三四五六七八九十]{1,2}[、.])\s+/.test(rawLine)
    const isTopLevelBullet = /^\s{0,1}[-*•·]\s+/.test(rawLine)
    const boldLead = trimmed.match(/^(?:[-*•·\d.)、\s]*)?\*\*([^*]{2,34})\*\*[：:\s—-]*(.*)$/)

    if (!isIndentedSubItem && (isTopLevelNumbered || (isTopLevelBullet && boldLead))) {
      let titlePart = ''
      let detailPart = ''
      if (boldLead) {
        titlePart = cleanMarkdownInline(boldLead[1])
        detailPart = boldLead[2].trim()
      } else {
        const stripped = cleanMarkdownInline(trimmed)
        const colonIdx = stripped.search(/[：:]/)
        if (colonIdx > 1 && colonIdx < 28) {
          titlePart = stripped.slice(0, colonIdx).trim()
          detailPart = stripped.slice(colonIdx + 1).trim()
        } else {
          titlePart = stripped
        }
      }

      if (!isNonOptionHeadingOrTitle(titlePart)) {
        listDrafts.push({
          title: titlePart,
          summaryParts: detailPart ? [detailPart] : []
        })
      }
    }

    if (currentHeadingDraft && currentHeadingLevel > 0 && currentHeadingDraft.summaryParts.length < 2) {
      const stripped = cleanMarkdownInline(trimmed)
      if (stripped.length >= 4 && !isNonOptionHeadingOrTitle(stripped)) {
        currentHeadingDraft.summaryParts.push(stripped)
      }
    }
  }

  // Prefer the deepest heading level that has >= 2 parallel non-excluded headings, else top-level list items
  for (const level of [3, 4, 2]) {
    const bucket = headingBuckets.get(level)
    if (bucket && bucket.length >= 2) {
      const fromHeadings = finalizeDrafts(bucket)
      if (fromHeadings.length >= 2) return fromHeadings
    }
  }

  const fromLists = finalizeDrafts(listDrafts)
  if (fromLists.length >= 2) {
    return fromLists
  }

  // Pass 3: Zero fabrication — return whatever genuine single option (or empty []) was found
  if (explicitOptions.length > 0) return explicitOptions
  return fromLists
}

function roleToHeuristicHint(role: NodeRole): string {
  if (role === 'implement') return '改动点'
  if (role === 'decision') return '方案'
  if (role === 'explore') return '原因'
  return '结论'
}

const CORE_CHANGE_SIGNAL_RE =
  /(?:新增|修复|根治|解决|改为|改成|支持|实现|移除|去掉|合并|精简|收成|统一|升级|优化|补齐|接入|保留|避免|保护|兼容|防抖|校验|串行|聚焦|剥离|过滤|覆盖|拆分|重炼|缓存|刷新)/

const CORE_DECISION_SIGNAL_RE =
  /(?:采用|改用|选用|选定|沿用|决定|定为|推荐|建议|不建议|优先|保留|放弃|排除|否决|权衡|取舍|对比|策略|架构|原则|结论|定论|方案|统一为|合在一起)/

const CORE_EXPLORE_SIGNAL_RE =
  /(?:原因|根因|是因为|不是.{1,18}而是|由于|之所以|定位到|排查发现|查清|发现|机制|边界|限制|原理|确认|导致|命中|冲突)/

const FRAMING_LEAD_PENALTY_RE =
  /^(?:经过.{1,10}(?:压测|对比|排查|调研|分析)|之前|原本|此前|目前现状|下面|具体如下|本次主要|这里有|我们看了)/

const HEAVY_CODE_NOISE_RE = /\b[a-z]+(?:[A-Z][a-zA-Z0-9]+){2,}\b/

const CORE_HIGH_PRIORITY_LABELS = new Set([
  '结论',
  '定论',
  '方案',
  '拍板方案',
  '推荐方案',
  '改动点',
  '核心改动',
  '原因',
  '根因',
  '取舍',
  '建议',
  '保护',
  '兼容'
])

const SECONDARY_LABELS = new Set(['背景', '现状', '留意', '下一步', '风险', '进展'])
const CHILD_FRAMING_ONLY_LABELS = new Set(['背景', '现状'])

function scoreDistillCandidate(params: {
  text: string
  label?: string
  sectionHint?: string
  role?: NodeRole
  isLatest?: boolean
  isLead?: boolean
}): number {
  const { text, label, sectionHint, role, isLatest, isLead } = params
  let score = 0

  if (isLatest) score += 4

  const effectiveTag = label ?? sectionHint
  if (effectiveTag) {
    if (CORE_HIGH_PRIORITY_LABELS.has(effectiveTag)) score += 5
    else if (SECONDARY_LABELS.has(effectiveTag)) score -= 3
  }

  const hasChange = CORE_CHANGE_SIGNAL_RE.test(text)
  const hasDecision = CORE_DECISION_SIGNAL_RE.test(text)
  const hasExplore = CORE_EXPLORE_SIGNAL_RE.test(text)

  if (hasChange) score += 3
  if (hasDecision) score += 3
  if (hasExplore) score += 2

  // Role-aligned semantic boost when extracting core points for a specific child node
  if (role === 'implement') {
    if (effectiveTag === '改动点' || effectiveTag === '核心改动') score += 3
    if (hasChange) score += 2
  } else if (role === 'decision') {
    if (
      effectiveTag === '方案' ||
      effectiveTag === '拍板方案' ||
      effectiveTag === '结论' ||
      effectiveTag === '定论' ||
      effectiveTag === '取舍'
    ) {
      score += 3
    }
    if (hasDecision) score += 2
  } else if (role === 'explore') {
    if (
      effectiveTag === '原因' ||
      effectiveTag === '根因' ||
      effectiveTag === '结论' ||
      effectiveTag === '定论'
    ) {
      score += 3
    }
    if (hasExplore) score += 2
  }

  // Gentle lead tie-breaker only when the opening sentence is not mere background framing
  if (isLead && !FRAMING_LEAD_PENALTY_RE.test(text) && !SECONDARY_LABELS.has(effectiveTag ?? '')) {
    score += 1
  }
  if (FRAMING_LEAD_PENALTY_RE.test(text)) score -= 3

  if (text.length >= 12 && text.length <= 84) score += 2
  else if (text.length > 110) score -= 1

  if (/[？?]$/.test(text)) score -= 4
  if (HEAVY_CODE_NOISE_RE.test(text)) score -= 2

  return score
}

function prefixLeafScope(body: string, scopeLabel: string, leafTitle: string): string {
  const cleanScope = scopeLabel.trim()
  if (!cleanScope) return body
  if (body.startsWith(`「${cleanScope}」`)) return body
  if (body.startsWith(`【${cleanScope}】`)) {
    return `「${cleanScope}」${body.slice(cleanScope.length + 2).replace(/^[：:]\s*/, '').trim()}`
  }
  const cleanTitle = leafTitle.trim()
  if (cleanTitle && body.startsWith(cleanTitle)) {
    const rest = body.slice(cleanTitle.length).replace(/^[：:]\s*/, '').trim()
    if (rest.length >= 4) {
      return `「${cleanScope}」${rest}`
    }
  }
  return `「${cleanScope}」${body}`
}

/**
 * Extracts STRICTLY 1 core conclusion/exclusion entry per effective bottom-most 2B leaf descendant
 * across the subtree (1 leaf = 1 entry, zero total-count cap, never reading parent context).
 * Pre-cleans sub-chat clutter, scores all candidate sentences semantically so the single most
 * important change, decision, scheme, or root cause wins per leaf, and formats each entry with
 * a consistent `「节点标题」` scope prefix for deterministic in-place incremental updates.
 */
function extractSubtreeHeuristicEntries(lineage?: DistillLineageContext): {
  decidedEntries: DistilledEntry[]
  rejectedEntries: DistilledEntry[]
  entryByNodeId: Map<string, DistilledEntry>
} {
  if (!lineage || lineage.descendants.length === 0) {
    return { decidedEntries: [], rejectedEntries: [], entryByNodeId: new Map() }
  }

  const scopeLabels = resolveDescendantScopeLabels(lineage.descendants)
  const decidedEntries: DistilledEntry[] = []
  const rejectedEntries: DistilledEntry[] = []
  const entryByNodeId = new Map<string, DistilledEntry>()

  for (const item of lineage.descendants) {
    const scopeLabel = scopeLabels.get(item.nodeId) ?? item.title.trim()
    if (item.status === 'decided') {
      const expanded = expandInlineMarkdownBoundaries(item.summary).trim()
      const preCleaned = cleanAssistantMessageForDistill(expanded) || expanded
      const lines = preCleaned
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !/^[-*_]{3,}$/.test(l) && !/^```/.test(l))

      interface ChildCandidate {
        label?: string
        rawBody: string
        body: string
        sectionHint?: string
        explicitSectionHint?: string
        score: number
        idx: number
      }

      const childCandidates: ChildCandidate[] = []
      let sectionHint: string | undefined
      let cIdx = 0

      for (const line of lines) {
        if (/^#{1,6}\s+/.test(line)) {
          const headingBody = line.replace(/^#{1,6}\s+/, '').trim()
          if (!/[：:]\s*.{6,}/.test(headingBody)) {
            sectionHint = inferSectionLabelHint(line) ?? sectionHint
            continue
          }
        }

        const extracted = extractLabeledDistillLine(line)
        if (!extracted.body) continue

        const parts =
          extracted.body.length > 200
            ? extracted.body
                .split(/(?<=[。！？!?])/)
                .map((p) => p.trim())
                .filter((p) => p.length >= 4)
            : [extracted.body]

        for (let partIdx = 0; partIdx < parts.length; partIdx += 1) {
          const sub =
            partIdx === 0
              ? { label: extracted.label, body: parts[0] }
              : extractLabeledDistillLine(parts[partIdx])
          const body = sub.body
          if (body.length < 4 || isNoisyDistillSentence(body)) continue

          const enrichedBody = prefixLeafScope(body, scopeLabel, item.title)
          const explicitLabel = partIdx === 0 ? extracted.label ?? sub.label : sub.label
          const effectiveHint = sectionHint ?? roleToHeuristicHint(item.role)
          const score = scoreDistillCandidate({
            text: body,
            label: explicitLabel,
            sectionHint,
            role: item.role,
            isLead: cIdx === 0
          })

          childCandidates.push({
            label: explicitLabel,
            rawBody: body,
            body: enrichedBody,
            sectionHint: effectiveHint,
            explicitSectionHint: sectionHint,
            score,
            idx: cIdx
          })
          cIdx += 1
        }
      }

      if (childCandidates.length > 0) {
        const isFramingCandidate = (cand: ChildCandidate): boolean => {
          const tag = cand.label ?? cand.explicitSectionHint
          if (tag && CHILD_FRAMING_ONLY_LABELS.has(tag)) return true
          if (!tag && FRAMING_LEAD_PENALTY_RE.test(cand.rawBody)) return true
          return false
        }
        const hasSubstantiveNonFraming = childCandidates.some((c) => !isFramingCandidate(c))
        const filtered = hasSubstantiveNonFraming
          ? childCandidates.filter((c) => !isFramingCandidate(c))
          : childCandidates

        filtered.sort((a, b) => b.score - a.score || a.idx - b.idx)

        // Strictly 1 core entry per bottom-most leaf node
        const top = filtered[0]
        const entry: DistilledEntry = {
          label: top.label,
          body: top.body,
          sectionHint: top.sectionHint
        }
        entryByNodeId.set(item.nodeId, entry)
        if (!decidedEntries.some((e) => isNearDuplicateSentence(e.body, entry.body))) {
          decidedEntries.push(entry)
        }
      } else if (item.title.trim().length >= 3) {
        const fallbackEntry: DistilledEntry = {
          label: roleToHeuristicHint(item.role),
          body: `「${scopeLabel}」已确认定案。`,
          sectionHint: roleToHeuristicHint(item.role)
        }
        entryByNodeId.set(item.nodeId, fallbackEntry)
        if (!decidedEntries.some((e) => isNearDuplicateSentence(e.body, fallbackEntry.body))) {
          decidedEntries.push(fallbackEntry)
        }
      }
    } else if (item.status === 'rejected') {
      const rawReason = item.summary.replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim()
      const cleanedReason = rawReason ? extractLabeledDistillLine(rawReason).body : ''
      const cleanReason =
        cleanedReason && !isNoisyDistillSentence(cleanedReason) ? cleanedReason : rawReason
      const body =
        !cleanReason || cleanReason === '未采纳'
          ? `已否决「${scopeLabel}」，暂不采纳。`
          : `已否决「${scopeLabel}」（${cleanReason}）。`
      const rejEntry: DistilledEntry = {
        label: '取舍',
        body
      }
      entryByNodeId.set(item.nodeId, rejEntry)
      if (!rejectedEntries.some((e) => isNearDuplicateSentence(e.body, body))) {
        rejectedEntries.push(rejEntry)
      }
    }
  }

  return { decidedEntries, rejectedEntries, entryByNodeId }
}

/**
 * Exports a deterministic 1-to-1 map of `leafNodeId -> core DistilledEntry` for parent convergence
 * guardrails so missing current leaves can be filled without ever reviving legacy parent bloat.
 */
export function extractSubtreeHeuristicEntryMap(
  lineage?: DistillLineageContext
): Map<string, DistilledEntry> {
  return extractSubtreeHeuristicEntries(lineage).entryByNodeId
}

/**
 * Compacts a Bot's latest reply (`lastSaid`), full multi-turn history (`messages`), optional
 * 2B subtree conclusions (`lineage`), and optional existing `previousConclusion` into clean,
 * plain-language labeled lines (`1. <2~4字标签>：<大白话结论>`).
 * - When `previousConclusion` has substantive historical entries, merges & appends new conclusions
 *   onto history with deduplication and evolution replacement instead of overwriting.
 * - Nodes with subtree descendants impose NO item or character cap (both fresh and incremental
 *   merge modes) so all historical conclusions, decided changes, and rejected exclusions stay intact.
 * Strictly NEVER extracts sentences from `lineage.parentContext`.
 * Shares the exact same input sanitization, noise filtering, merge, and formatting rules as AI distillation.
 */
export function distillConclusionHeuristic(
  lastSaid: string,
  nodeTitle: string,
  messages?: readonly ChatHistoryMessage[],
  lineage?: DistillLineageContext,
  previousConclusion?: string
): string {
  const historicalEntries = parseHistoricalDistillEntries(previousConclusion)
  const hasHistorical = historicalEntries.length > 0

  const inProgressFallback = () =>
    formatDistilledEntries(
      [{ label: '进展', body: `关于「${nodeTitle}」目前还在推进中，暂未形成明确结论。` }],
      { maxSentences: 1, maxTotalChars: 220, maxBodyChars: 80 }
    )

  const noReplyFallback = () =>
    formatDistilledEntries(
      [
        {
          label: '现状',
          body: `关于「${nodeTitle}」暂未读取到明确结论，可等对话完成后再提炼或手动补充。`
        }
      ],
      { maxSentences: 1, maxTotalChars: 220, maxBodyChars: 80 }
    )

  const preserveHistoryFallback = (unlimited: boolean) =>
    mergeDistilledConclusions(previousConclusion, [], {
      preferIncomingOnMatch: false,
      unlimited
    })

  const cleanedMessages = filterDistillMessages(messages, Number.POSITIVE_INFINITY)
  const assistantTexts = cleanedMessages
    .filter((m) => m.role === 'assistant' && m.text.trim().length > 0)
    .map((m) => m.text.trim())

  const cleanedLastSaid = cleanAssistantMessageForDistill(lastSaid)
  const hadAnyRawAssistant =
    Boolean(messages?.some((m) => m.role === 'assistant' && m.text.trim().length > 0)) ||
    lastSaid.trim().length > 0

  const sourceChunks: Array<{ text: string; isLatest: boolean }> =
    assistantTexts.length > 0
      ? assistantTexts.map((text, idx, arr) => ({
          text,
          isLatest: idx === arr.length - 1
        }))
      : cleanedLastSaid
        ? [{ text: cleanedLastSaid, isLatest: true }]
        : []

  const { decidedEntries: subtreeDecidedEntries, rejectedEntries: subtreeRejectedEntries } =
    extractSubtreeHeuristicEntries(lineage)
  const allSubtreeEntries: DistilledEntry[] = [...subtreeDecidedEntries, ...subtreeRejectedEntries]

  interface CandidateSentence {
    text: string
    label?: string
    sectionHint?: string
    idx: number
    turnIdx: number
    isLatest: boolean
    isLead: boolean
    isExplicitList: boolean
  }

  const rawCandidates: CandidateSentence[] = []
  let globalIdx = 0

  for (let turnIdx = 0; turnIdx < sourceChunks.length; turnIdx += 1) {
    const chunk = sourceChunks[turnIdx]
    const lines = expandInlineMarkdownBoundaries(chunk.text)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line) && !/^```/.test(line))

    let chunkSentenceCount = 0
    let sectionHint: string | undefined

    for (const line of lines) {
      // Track Markdown headings as semantic label hints (e.g. "### ✨ 顺手做了哪些根治" -> "改动点")
      if (/^#{1,6}\s+/.test(line)) {
        const headingBody = line.replace(/^#{1,6}\s+/, '').trim()
        if (!/[：:]\s*.{6,}/.test(headingBody)) {
          sectionHint = inferSectionLabelHint(line) ?? sectionHint
          continue
        }
      }

      const isExplicitList = /^([-*•·]|\d{1,4}[.)、．]|[一二三四五六七八九十]+[、.．])\s+/.test(line)
      const extracted = extractLabeledDistillLine(line)
      if (!extracted.body) continue

      const rawParts =
        isExplicitList && extracted.body.length <= 200
          ? [extracted.body]
          : extracted.body
              .split(/(?<=[。！？!?])/)
              .map((p) => p.trim())
              .filter((p) => p.length >= 6)

      for (let partIdx = 0; partIdx < rawParts.length; partIdx += 1) {
        const sub = extractLabeledDistillLine(rawParts[partIdx])
        const body = sub.body
        if (body.length < 6) continue
        if (isNoisyDistillSentence(body)) continue

        const explicitLabel = partIdx === 0 ? extracted.label ?? sub.label : sub.label
        rawCandidates.push({
          text: body,
          label: explicitLabel,
          sectionHint,
          idx: globalIdx,
          turnIdx,
          isLatest: chunk.isLatest,
          isLead: chunkSentenceCount === 0,
          isExplicitList
        })
        globalIdx += 1
        chunkSentenceCount += 1
      }
    }
  }

  // True multi-turn consolidation: eliminate earlier V1/V2 sentences superseded or duplicated by later turns
  // while keeping independent earlier conclusions intact.
  const candidates: CandidateSentence[] = []
  for (const cand of rawCandidates) {
    let firstReplacedIdx = -1
    const kept: CandidateSentence[] = []
    for (let i = 0; i < candidates.length; i += 1) {
      const earlier = candidates[i]
      const isDuplicate = isNearDuplicateSentence(earlier.text, cand.text)
      const isSuperseded =
        (cand.turnIdx > earlier.turnIdx || cand.idx > earlier.idx) &&
        isSupersededHistoricalEntry({ body: earlier.text }, { body: cand.text })
      if (isDuplicate || isSuperseded) {
        if (firstReplacedIdx < 0) firstReplacedIdx = kept.length
        continue
      }
      kept.push(earlier)
    }
    if (firstReplacedIdx >= 0) {
      kept.splice(firstReplacedIdx, 0, cand)
    } else {
      kept.push(cand)
    }
    candidates.length = 0
    candidates.push(...kept)
  }

  const scored = candidates.map((c) => ({
    ...c,
    score: scoreDistillCandidate({
      text: c.text,
      label: c.label,
      sectionHint: c.sectionHint,
      isLatest: c.isLatest,
      isLead: c.isLead && c.isLatest
    })
  }))

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)

  // Parent mode (has effective 2B subtree leaves):
  // ALWAYS converge strictly to current effective bottom-most leaves (1 leaf = 1 line) + at most 1
  // independent own dialogue sentence, completely purging any legacy 64+ line unscoped/intermediate/duplicate bloat.
  if (allSubtreeEntries.length > 0) {
    const combined: DistilledEntry[] = []
    if (scored.length > 0) {
      const topOwn = scored.find(
        (cand) => !allSubtreeEntries.some((e) => isNearDuplicateSentence(e.body, cand.text))
      )
      if (topOwn) {
        combined.push({
          label: topOwn.label,
          body: topOwn.text,
          sectionHint: topOwn.sectionHint
        })
      }
    }

    for (const childEntry of allSubtreeEntries) {
      if (combined.some((e) => isNearDuplicateSentence(e.body, childEntry.body))) continue
      combined.push(childEntry)
    }

    const formatted = formatDistilledEntries(combined)
    return formatted || inProgressFallback()
  }

  // Single leaf node incremental consolidation mode (no subtree, has existing historical conclusion)
  if (hasHistorical) {
    const freshEntries: DistilledEntry[] = []
    const pushFresh = (entry: DistilledEntry): void => {
      if (freshEntries.some((existing) => isNearDuplicateSentence(existing.body, entry.body))) {
        return
      }
      freshEntries.push(entry)
    }

    if (scored.length > 0) {
      const selectedOwn: CandidateSentence[] = []
      for (const cand of scored) {
        if (selectedOwn.some((s) => isNearDuplicateSentence(s.text, cand.text))) continue
        selectedOwn.push(cand)
        if (selectedOwn.length >= MAX_SINGLE_NODE_DISTILL_SENTENCES) break
      }
      selectedOwn.sort((a, b) => a.idx - b.idx)
      for (const item of selectedOwn) {
        pushFresh({
          label: item.label,
          body: item.text,
          sectionHint: item.sectionHint
        })
      }
    }

    if (freshEntries.length === 0) {
      return (
        preserveHistoryFallback(false) ||
        (hadAnyRawAssistant ? inProgressFallback() : noReplyFallback())
      )
    }

    const merged = mergeDistilledConclusions(previousConclusion, freshEntries, {
      preferIncomingOnMatch: true,
      unlimited: false,
      replaceSameScopeInPlace: false,
      isHistoricalSupersededByConversation: (hist) =>
        candidates.some((cand) => isSupersededHistoricalEntry(hist, { body: cand.text })),
      maxSentences: MAX_SINGLE_NODE_DISTILL_SENTENCES,
      maxTotalChars: MAX_MERGED_DISTILL_CHARS,
      maxBodyChars: MAX_MERGED_DISTILL_BODY_CHARS
    })
    return merged || preserveHistoryFallback(false) || inProgressFallback()
  }

  // Fresh first-version mode for single leaf node (no subtree, no existing historical conclusion)
  if (scored.length === 0) {
    return hadAnyRawAssistant ? inProgressFallback() : noReplyFallback()
  }

  // Strictly concise: 2-3 core points, hard capped at <= 4 points even for long 20+ item chats.
  const selected: Array<(typeof scored)[number]> = []
  for (const cand of scored) {
    if (selected.some((s) => isNearDuplicateSentence(s.text, cand.text))) continue
    if (selected.length < 3) {
      selected.push(cand)
    } else if (
      selected.length < MAX_SINGLE_NODE_DISTILL_SENTENCES &&
      cand.score >= 6 &&
      !SECONDARY_LABELS.has(cand.label ?? cand.sectionHint ?? '')
    ) {
      selected.push(cand)
    }
    if (selected.length >= MAX_SINGLE_NODE_DISTILL_SENTENCES) break
  }

  selected.sort((a, b) => a.idx - b.idx)

  const formatted = formatDistilledEntries(
    selected.map((item) => ({
      label: item.label,
      body: item.text,
      sectionHint: item.sectionHint
    })),
    {
      maxSentences: MAX_SINGLE_NODE_DISTILL_SENTENCES,
      maxTotalChars: MAX_FRESH_DISTILL_CHARS,
      maxBodyChars: MAX_MERGED_DISTILL_BODY_CHARS
    }
  )

  return formatted || inProgressFallback()
}

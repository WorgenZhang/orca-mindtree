const PUA_START = '\uE000'
const PUA_END = '\uE001'

/**
 * Escapes HTML special characters to strictly prevent XSS when rendering rich preview markup.
 * @param {unknown} text
 * @returns {string}
 */
export function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Returns true if `url` is a safe HTTP(S) URL suitable for a non-executable tooltip attribute.
 * @param {string} url
 * @returns {boolean}
 */
function isSafeHttpUrl(url) {
  return /^https?:\/\/\S+$/i.test(url.trim())
}

/**
 * Protects valid paired inline code spans (`...`) with private-use placeholders so structural
 * recovery and inline formatting never split or corrupt literal code content (e.g. `###`, `---`).
 * @param {string} text
 * @param {string[]} codeSlots
 * @returns {string}
 */
function protectInlineCode(text, codeSlots) {
  return text.replace(/`([^`\n]+)`/g, (_match, inner) => {
    const idx = codeSlots.length
    codeSlots.push(inner)
    return `${PUA_START}C${idx}${PUA_END}`
  })
}

/**
 * Restores inline code placeholders back to `` `...` `` syntax.
 * @param {string} text
 * @param {string[]} codeSlots
 * @returns {string}
 */
function restoreInlineCodeRaw(text, codeSlots) {
  return text.replace(/\uE000C(\d+)\uE001/g, (_m, idxStr) => {
    const inner = codeSlots[Number(idxStr)]
    return inner !== undefined ? `\`${inner}\`` : ''
  })
}

/**
 * Splits a single flattened line containing a Markdown table (e.g. `## Heading | A | B | |---|---| | 1 | 2 |`)
 * into separate lines.
 * @param {string} line
 * @returns {string}
 */
function recoverFlattenedTableLine(line) {
  if (!/\|\s*:?-{3,}:?\s*\|/.test(line)) return line
  let out = line
  const firstPipe = out.indexOf('|')
  if (firstPipe > 0) {
    const before = out.slice(0, firstPipe).trim()
    const rest = out.slice(firstPipe).trim()
    if (before && rest.startsWith('|')) {
      out = `${before}\n${rest}`
    }
  }
  out = out.replace(/\|\s+\|/g, '|\n|')
  return out
}

/**
 * Gently splits flattened unordered list items (` - ` / ` • `) on a single line while avoiding
 * prose dashes such as `SSE - HTTP/2` or `authorized-projects`.
 * @param {string} line
 * @returns {string}
 */
function recoverFlattenedBullets(line) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('|') || trimmed.startsWith('>')) return line

  const re = /\s+([-•])\s+(?=\S)/g
  const matches = Array.from(line.matchAll(re))
  if (matches.length === 0) return line

  const startsWithHeading = /^#{1,6}\s+/.test(trimmed)
  const multipleBullets = matches.length >= 2

  let out = ''
  let lastIndex = 0
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]
    const matchIdx = m.index ?? 0
    const marker = m[1]
    const before = line.slice(0, matchIdx).trimEnd()
    const after = line.slice(matchIdx + m[0].length)
    const prevChar = before.length > 0 ? before[before.length - 1] : ''

    const afterStrongOrCode =
      after.startsWith('**') ||
      after.startsWith('__') ||
      after.startsWith('[x] ') ||
      after.startsWith('[ ] ') ||
      after.startsWith('[X] ') ||
      after.startsWith(PUA_START)
    const prevBoundary = /[。！？!?：:；;）)」】*”]/.test(prevChar) || prevChar === PUA_END
    const headingFirstBullet = startsWithHeading && i === 0

    if (headingFirstBullet || prevBoundary || afterStrongOrCode || multipleBullets) {
      out += `${line.slice(lastIndex, matchIdx)}\n${marker} `
      lastIndex = matchIdx + m[0].length
    }
  }
  out += line.slice(lastIndex)
  return out
}

/**
 * Gently splits flattened ordered list items (`1）... 2）...` or `1. ... 2. ...`) when a sequential
 * multi-item numbering pattern is clearly present. Never breaks decimals (`v1.2`, `3.5 GB`).
 * @param {string} line
 * @returns {string}
 */
function recoverFlattenedOrderedList(line) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('|') || trimmed.startsWith('>')) return line

  // Case A: Chinese full-width paren numbering `1）... 2）...`
  if (/(?:^|[：:；;。！？!?\s])1）/.test(line) && /[；;。！？!?\s]2）/.test(line)) {
    let expected = 1
    return line.replace(/(^|[：:；;。！？!?\s])(\d{1,2})）\s*/g, (full, lead, numStr) => {
      const n = Number(numStr)
      if (n === expected) {
        expected += 1
        const cleanLead = lead === '；' || lead === ';' ? '' : lead.trimEnd()
        return `${cleanLead ? `${cleanLead}\n` : '\n'}${n}. `
      }
      return full
    })
  }

  // Case B: Western `1. ... 2. ...` or `1) ... 2) ...`
  const hasOne = /(?:^|[：:；;。！？!?\s])1([.)])\s+\S/.exec(line)
  if (hasOne) {
    const delim = hasOne[1]
    const escapedDelim = delim === '.' ? '\\.' : '\\)'
    const hasTwo = new RegExp(`[：:；;。！？!?\\s]2${escapedDelim}\\s+\\S`).test(line)
    if (hasTwo) {
      let expected = 1
      const itemRe = new RegExp(`(^|[：:；;。！？!?\\s])(\\d{1,2})${escapedDelim}\\s+`, 'g')
      return line.replace(itemRe, (full, lead, numStr) => {
        const n = Number(numStr)
        if (n === expected) {
          expected += 1
          const cleanLead = lead === '；' || lead === ';' ? '' : lead.trimEnd()
          return `${cleanLead ? `${cleanLead}\n` : '\n'}${n}. `
        }
        return full
      })
    }
  }

  return line
}

/**
 * Gently breaks an overly dense single-line plain-prose paragraph at natural Chinese sentence
 * boundaries outside quotes/parentheses so historical squashed replies stay scannable.
 * @param {string} text
 * @returns {string[]}
 */
function splitDensePlainProse(text) {
  const s = text.trim()
  if (s.length <= 72) return [s]

  const boundaries = []
  let depth = 0
  let inQuote = false
  let inBold = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '*' && s[i + 1] === '*') {
      inBold = !inBold
      i += 1
      continue
    }
    if (ch === '（' || ch === '(' || ch === '「' || ch === '【' || ch === '《') {
      depth += 1
    } else if (ch === '）' || ch === ')' || ch === '」' || ch === '】' || ch === '》') {
      depth = Math.max(0, depth - 1)
    } else if (ch === '“' || ch === '"') {
      inQuote = !inQuote
    } else if (ch === '”') {
      inQuote = false
    } else if (depth === 0 && !inQuote && !inBold && (ch === '。' || ch === '！' || ch === '？')) {
      boundaries.push(i + 1)
    }
  }

  if (boundaries.length === 0) return [s]

  const parts = []
  let start = 0
  for (const cut of boundaries) {
    const segLen = cut - start
    const remLen = s.length - cut
    if (segLen >= 22 && remLen >= 18) {
      parts.push(s.slice(start, cut).trim())
      start = cut
      if (parts.length >= 2) break
    }
  }
  const tail = s.slice(start).trim()
  if (tail) parts.push(tail)
  return parts.length > 0 ? parts : [s]
}

/**
 * Normalizes raw reply text and gently recovers paragraph/heading/list/table structure from
 * historical or CLI-flattened single-line replies while strictly protecting code blocks and
 * inline code spans.
 * @param {string} rawText
 * @returns {string}
 */
export function recoverFlattenedMarkdown(rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''

  // Split by fenced code blocks so code fences are never altered by structural recovery
  const fenceRe = /(^|\n)(```[^\n]*\n[\s\S]*?(?:\n```(?=\s*(?:\n|$))|$))/g
  const chunks = []
  let cursor = 0
  for (const m of normalized.matchAll(fenceRe)) {
    const start = (m.index ?? 0) + m[1].length
    if (start > cursor) {
      chunks.push({ isCode: false, text: normalized.slice(cursor, start) })
    }
    chunks.push({ isCode: true, text: m[2] })
    cursor = start + m[2].length
  }
  if (cursor < normalized.length) {
    chunks.push({ isCode: false, text: normalized.slice(cursor) })
  }

  const rebuilt = chunks.map((chunk) => {
    if (chunk.isCode) return chunk.text

    const codeSlots = []
    let text = protectInlineCode(chunk.text, codeSlots)

    // 1. Replace standalone or inline flattened horizontal rules (` --- `, ` *** `, ` ___ `)
    text = text.replace(/(?:^|\n)[ \t]*(?:[-*_][ \t]*){3,}(?=\n|$)/g, '\n\n')
    text = text.replace(/[ \t]+(?:---+|\*\*\*+|___+)(?=[ \t]+|\n|$)/g, '\n\n')
    text = text.replace(/^(?:---+|\*\*\*+|___+)[ \t]+/gm, '')

    // 2. Recover flattened ATX headings (`## ` .. `###### `) embedded mid-line
    text = text.replace(/[ \t]+(#{2,6}[ \t]+\S)/g, '\n\n$1')

    // 3. Process line-by-line for flattened tables, bullets, and ordered lists
    const expandedLines = []
    for (const rawLine of text.split('\n')) {
      const tableExpanded = recoverFlattenedTableLine(rawLine)
      for (const subLine of tableExpanded.split('\n')) {
        const bulletExpanded = recoverFlattenedBullets(subLine)
        for (const bLine of bulletExpanded.split('\n')) {
          const orderedExpanded = recoverFlattenedOrderedList(bLine)
          expandedLines.push(orderedExpanded)
        }
      }
    }

    text = expandedLines.join('\n')
    text = restoreInlineCodeRaw(text, codeSlots)
    return text.replace(/\n{3,}/g, '\n\n')
  })

  return rebuilt.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Strips unmatched/dangling markdown syntax left behind by 200-char CLI truncation
 * (e.g. trailing `**🔍 问明白 / ⚖️ 定方` or ``（`identit``) without touching normal punctuation
 * like `2 * 3 = 6`, `C#`, `#42`, or `snake_case`.
 * @param {string} text
 * @returns {string}
 */
function stripDanglingInlineMarkers(text) {
  let out = text
  // Dangling unclosed ** or ~~ (valid pairs were already tokenized before this runs)
  out = out.replace(/\*\*/g, '')
  out = out.replace(/~~/g, '')
  // Dangling unclosed backtick (valid paired `code` was already tokenized)
  out = out.replace(/`/g, '')
  // Truncated trailing markdown link/image syntax like `[text](https://...` or `![alt](...`
  out = out.replace(/!?\[([^\]\n]+)\]\([^)\n]*$/, '$1')
  // Trailing lone `*` right after punctuation/end from truncated bold/italic
  out = out.replace(/(?:^|\s)\*$/g, '')
  return out
}

/**
 * Restores inline placeholders (`code`, `link`, `escape`) inside a string into typed segments.
 * @param {string} text
 * @param {Array<{ type: 'code' | 'link' | 'escape', text: string, url?: string }>} tokens
 * @returns {Array<{ type: string, text?: string, url?: string, segments?: unknown[] }>}
 */
function restorePlaceholdersToSegments(text, tokens) {
  const segments = []
  const re = /\uE000T(\d+)\uE001/g
  let last = 0
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0
    if (idx > last) {
      const plain = stripDanglingInlineMarkers(text.slice(last, idx))
      if (plain) segments.push({ type: 'text', text: plain })
    }
    const tok = tokens[Number(m[1])]
    if (tok) {
      if (tok.type === 'code') {
        segments.push({ type: 'code', text: tok.text })
      } else if (tok.type === 'link') {
        segments.push({
          type: 'link',
          text: tok.text,
          ...(tok.url ? { url: tok.url } : {})
        })
      } else if (tok.type === 'escape') {
        segments.push({ type: 'text', text: tok.text })
      }
    }
    last = idx + m[0].length
  }
  if (last < text.length) {
    const tail = stripDanglingInlineMarkers(text.slice(last))
    if (tail) segments.push({ type: 'text', text: tail })
  }
  return segments
}

/**
 * Strictly linear-time O(N) scanner for Markdown images `![alt](url)` and links `[label](url)`.
 * Supports balanced parentheses inside URLs (e.g. Wikipedia links or `javascript:alert(1)`),
 * optional `"title"`, and truncated trailing links/images (`[label](https://...`) without any
 * nested-quantifier regex backtracking.
 * @param {string} input
 * @param {'image' | 'link'} mode
 * @param {(label: string, url: string | undefined) => string} replacer
 * @returns {string}
 */
function replaceMarkdownRefs(input, mode, replacer) {
  const len = input.length
  if (!input.includes('](')) return input

  const isImage = mode === 'image'
  const lastCloseParen = input.lastIndexOf(')')
  const lastNewline = input.lastIndexOf('\n')
  let out = ''
  let i = 0
  let cachedClose = -1

  while (i < len) {
    const matchedStart = isImage
      ? input[i] === '!' && input[i + 1] === '['
      : input[i] === '['
    if (!matchedStart) {
      out += input[i]
      i += 1
      continue
    }

    const labelStart = isImage ? i + 2 : i + 1
    if (cachedClose < labelStart) {
      cachedClose = input.indexOf(']', labelStart)
    }
    if (cachedClose === -1) {
      out += input.slice(i)
      break
    }

    const closeBracket = cachedClose
    if (input[closeBracket + 1] !== '(') {
      out += input.slice(i, closeBracket + 1)
      i = closeBracket + 1
      continue
    }

    // Never allow a newline inside the label; skip past the newline in O(1) amortized time
    const nlIdx = input.indexOf('\n', labelStart)
    if (nlIdx !== -1 && nlIdx < closeBracket) {
      out += input.slice(i, nlIdx + 1)
      i = nlIdx + 1
      continue
    }

    // Jump directly to any nested opening `[` (or `![`) inside the label to guarantee O(N)
    const innerOpen = isImage
      ? input.indexOf('![', labelStart)
      : input.indexOf('[', labelStart)
    if (innerOpen !== -1 && innerOpen < closeBracket) {
      out += input.slice(i, innerOpen)
      i = innerOpen
      continue
    }

    const label = input.slice(labelStart, closeBracket)
    if (!isImage && label.length === 0) {
      out += input.slice(i, closeBracket + 1)
      i = closeBracket + 1
      continue
    }

    // Scan URL starting right after `(` with balanced parentheses
    const urlStart = closeBracket + 2
    let j = urlStart
    let parenDepth = 1
    while (j < len) {
      const ch = input[j]
      if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') {
        break
      }
      if (ch === '(') {
        parenDepth += 1
      } else if (ch === ')') {
        parenDepth -= 1
        if (parenDepth === 0) break
      }
      j += 1
    }

    const rawUrl = input.slice(urlStart, j)
    let endParen = -1

    if (j < len && input[j] === ')' && parenDepth === 0) {
      endParen = j
    } else if (
      rawUrl.length > 0 &&
      parenDepth === 1 &&
      j < len &&
      (input[j] === ' ' || input[j] === '\t')
    ) {
      let k = j
      while (k < len && (input[k] === ' ' || input[k] === '\t')) k += 1
      if (k < len && input[k] === '"') {
        k += 1
        while (k < len && input[k] !== '"' && input[k] !== '\n') k += 1
        if (k < len && input[k] === '"' && input[k + 1] === ')') {
          endParen = k + 1
        }
      }
    }

    if (endParen !== -1 && rawUrl.length > 0) {
      out += replacer(label, rawUrl)
      i = endParen + 1
      continue
    }

    // Truncated trailing link/image at end of string (e.g. 200-char CLI preview cutoff):
    // `[label](https://github.com/owner/repo-` or `[label](https://example.com "unclosed`
    if (
      parenDepth >= 1 &&
      lastCloseParen < j &&
      lastNewline < j &&
      (isImage || label.trim().length > 0)
    ) {
      out += replacer(label, undefined)
      i = len
      break
    }

    out += input[i]
    i += 1
  }

  return out
}

/**
 * Parses inline Markdown into typed segments with full protection for code spans, links,
 * bold (including nested inline code), italic, strikethrough, and truncated trailing syntax.
 * @param {string} raw
 * @returns {Array<{ type: string, text?: string, url?: string, segments?: unknown[] }>}
 */
export function parseInlineSegments(raw) {
  let s = String(raw ?? '').trim()
  if (!s) return []

  /** @type {Array<{ type: 'code' | 'link' | 'escape', text: string, url?: string }>} */
  const tokens = []
  const pushToken = (tok) => {
    const id = tokens.length
    tokens.push(tok)
    return `${PUA_START}T${id}${PUA_END}`
  }

  // 1. Protect escaped markdown punctuation (\*, \#, \`, \_, \[, \], \~)
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!~])/g, (_m, ch) =>
    pushToken({ type: 'escape', text: ch })
  )

  // 2. Protect valid paired inline code (`...`)
  s = s.replace(/`([^`\n]+)`/g, (_m, inner) => pushToken({ type: 'code', text: inner }))

  // 3. Replace Markdown images ![alt](url) with clean alt text (O(N), supports balanced parens & truncation)
  s = replaceMarkdownRefs(s, 'image', (alt) => (alt.trim() ? alt.trim() : '图片'))

  // 4. Protect Markdown links [label](url) (O(N), supports balanced parens & truncated trailing links)
  s = replaceMarkdownRefs(s, 'link', (label, url) =>
    pushToken({
      type: 'link',
      text: label.trim(),
      url: url && isSafeHttpUrl(url) ? url.trim() : undefined
    })
  )

  // 5. Parse paired inline emphasis / strikethrough tokens cleanly without touching `2 * 3` or `foo_bar`
  const inlineRe =
    /\*\*\*([^\s*](?:(?!\*\*\*)[^\n])*?[^\s*]|[^\s*])\*\*\*|\*\*([^\s*](?:(?!\*\*)[^\n])*?[^\s*]|[^\s*])\*\*|(?<![A-Za-z0-9_])__([^\s_](?:(?!__)[^\n])*?[^\s_]|[^\s_])__(?![A-Za-z0-9_])|~~([^\s~](?:(?!~~)[^\n])*?[^\s~]|[^\s~])~~|(?<!\*)\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)|(?<![A-Za-z0-9_])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![A-Za-z0-9_])/g

  const segments = []
  let last = 0
  for (const m of s.matchAll(inlineRe)) {
    const idx = m.index ?? 0
    if (idx > last) {
      segments.push(...restorePlaceholdersToSegments(s.slice(last, idx), tokens))
    }

    if (m[1] !== undefined) {
      const inner = restorePlaceholdersToSegments(m[1], tokens)
      if (inner.length > 0) segments.push({ type: 'strong_em', segments: inner })
    } else if (m[2] !== undefined || m[3] !== undefined) {
      const inner = restorePlaceholdersToSegments(m[2] ?? m[3], tokens)
      if (inner.length > 0) segments.push({ type: 'strong', segments: inner })
    } else if (m[4] !== undefined) {
      const inner = restorePlaceholdersToSegments(m[4], tokens)
      if (inner.length > 0) segments.push({ type: 'del', segments: inner })
    } else if (m[5] !== undefined || m[6] !== undefined) {
      const inner = restorePlaceholdersToSegments(m[5] ?? m[6], tokens)
      if (inner.length > 0) segments.push({ type: 'em', segments: inner })
    }

    last = idx + m[0].length
  }

  if (last < s.length) {
    segments.push(...restorePlaceholdersToSegments(s.slice(last), tokens))
  }

  return segments
}

/**
 * Extracts plain text from parsed inline segments.
 * @param {Array<{ type: string, text?: string, segments?: unknown[] }>} segments
 * @returns {string}
 */
function segmentsToPlainText(segments) {
  let out = ''
  for (const seg of segments) {
    if (Array.isArray(seg.segments)) {
      out += segmentsToPlainText(seg.segments)
    } else if (typeof seg.text === 'string') {
      out += seg.text
    }
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

/**
 * Renders parsed inline segments to strictly XSS-escaped HTML.
 * @param {Array<{ type: string, text?: string, url?: string, segments?: unknown[] }>} segments
 * @returns {string}
 */
function segmentsToHtml(segments) {
  let out = ''
  for (const seg of segments) {
    if (seg.type === 'text') {
      out += escapeHtml(seg.text ?? '')
    } else if (seg.type === 'code') {
      out += `<code class="mv-rp-code">${escapeHtml(seg.text ?? '')}</code>`
    } else if (seg.type === 'link') {
      const titleAttr = seg.url ? ` title="${escapeHtml(seg.url)}"` : ''
      out += `<span class="mv-rp-link"${titleAttr}>${escapeHtml(seg.text ?? '')}</span>`
    } else if (seg.type === 'strong') {
      out += `<strong class="mv-rp-strong">${segmentsToHtml(seg.segments || [])}</strong>`
    } else if (seg.type === 'strong_em') {
      out += `<strong class="mv-rp-strong"><em>${segmentsToHtml(seg.segments || [])}</em></strong>`
    } else if (seg.type === 'em') {
      out += `<em class="mv-rp-em">${segmentsToHtml(seg.segments || [])}</em>`
    } else if (seg.type === 'del') {
      out += `<del class="mv-rp-del">${segmentsToHtml(seg.segments || [])}</del>`
    }
  }
  return out
}

/**
 * Parses a Markdown table row `| a | b | c |` into trimmed non-empty cell strings.
 * @param {string} line
 * @returns {string[]}
 */
function splitTableCells(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed
    .split('|')
    .map((cell) => cell.trim())
    .filter((cell) => cell.length > 0)
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return false
  return /^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/.test(trimmed)
}

function isHorizontalRuleLine(line) {
  return /^(?:[-*_]\s*){3,}$/.test(line.trim())
}

/**
 * Parses raw reply text (either multi-line Markdown or flattened historical single-line text)
 * into clean, structured preview blocks and plain lines.
 * @param {string} rawText
 * @returns {{ blocks: Array<Record<string, unknown>>, plainLines: string[], plainText: string }}
 */
export function parseReplyPreview(rawText) {
  const recovered = recoverFlattenedMarkdown(rawText)
  if (!recovered) {
    return { blocks: [], plainLines: [], plainText: '' }
  }

  const lines = recovered.split('\n')
  /** @type {Array<Record<string, unknown>>} */
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    if (!trimmed || isHorizontalRuleLine(trimmed) || isTableSeparatorLine(trimmed)) {
      i += 1
      continue
    }

    // 1. Fenced code block
    if (/^```/.test(trimmed)) {
      const codeLines = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i].replace(/\s+$/, ''))
        i += 1
      }
      if (i < lines.length && /^```/.test(lines[i].trim())) {
        i += 1
      }
      const codeText = codeLines.join('\n').trim()
      if (codeText) {
        blocks.push({ type: 'code', text: codeText })
      }
      continue
    }

    // 2. ATX heading (# .. ######)
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+?)(?:\s+#+\s*)?$/)
    if (headingMatch) {
      const segments = parseInlineSegments(headingMatch[1])
      const plain = segmentsToPlainText(segments)
      if (plain) {
        blocks.push({ type: 'heading', text: plain, segments })
      }
      i += 1
      continue
    }

    // 3. Markdown table block
    if (trimmed.startsWith('|') && trimmed.split('|').length >= 3) {
      const tableLines = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tableLines.push(lines[i].trim())
        i += 1
      }
      const nonSepRows = tableLines.filter((l) => !isTableSeparatorLine(l))
      const hasSep = tableLines.some((l) => isTableSeparatorLine(l))
      const dataRows = hasSep && nonSepRows.length > 1 ? nonSepRows.slice(1) : nonSepRows
      const items = []
      for (const row of dataRows) {
        const cells = splitTableCells(row)
        if (cells.length === 0) continue
        const headCell = /^\*\*.*\*\*$/.test(cells[0]) ? cells[0] : `**${cells[0]}**`
        const rowSource =
          cells.length === 1
            ? cells[0]
            : cells.length === 2
              ? `${headCell}：${cells[1]}`
              : `${headCell}：${cells.slice(1).join(' · ')}`
        const segments = parseInlineSegments(rowSource)
        const plain = segmentsToPlainText(segments)
        if (plain) {
          items.push({ marker: '•', text: plain, segments })
        }
      }
      if (items.length > 0) {
        blocks.push({ type: 'list', ordered: false, items })
      }
      continue
    }

    // 4. Blockquote (`> ...`)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        const content = lines[i].trim().replace(/^>\s?/, '').trim()
        if (content) quoteLines.push(content)
        i += 1
      }
      const joined = quoteLines.join(' ')
      const segments = parseInlineSegments(joined)
      const plain = segmentsToPlainText(segments)
      if (plain) {
        blocks.push({ type: 'quote', text: plain, segments })
      }
      continue
    }

    // 5. Unordered list (`- `, `* `, `+ `, `• `) including task lists (`- [x] `, `- [ ] `)
    const ulMatch = trimmed.match(/^[-*+•]\s+(.+)$/)
    if (ulMatch) {
      const items = []
      while (i < lines.length) {
        const t = lines[i].trim()
        const m = t.match(/^[-*+•]\s+(.+)$/)
        if (!m) break
        let body = m[1].trim()
        let marker = '•'
        const taskMatch = body.match(/^\[([ xX])\]\s+(.+)$/)
        if (taskMatch) {
          marker = taskMatch[1].toLowerCase() === 'x' ? '☑' : '☐'
          body = taskMatch[2].trim()
        }
        const segments = parseInlineSegments(body)
        const plain = segmentsToPlainText(segments)
        if (plain) {
          items.push({ marker, text: plain, segments })
        }
        i += 1
      }
      if (items.length > 0) {
        blocks.push({ type: 'list', ordered: false, items })
      }
      continue
    }

    // 6. Ordered list (`1. `, `2) `, `1、`)
    const olMatch = trimmed.match(/^(\d{1,2})[.)、]\s+(.+)$/)
    if (olMatch) {
      const items = []
      while (i < lines.length) {
        const t = lines[i].trim()
        const m = t.match(/^(\d{1,2})[.)、]\s+(.+)$/)
        if (!m) break
        const segments = parseInlineSegments(m[2].trim())
        const plain = segmentsToPlainText(segments)
        if (plain) {
          items.push({ marker: `${m[1]}.`, text: plain, segments })
        }
        i += 1
      }
      if (items.length > 0) {
        blocks.push({ type: 'list', ordered: true, items })
      }
      continue
    }

    // 7. Regular paragraph (merge consecutive plain lines until blank line or block boundary)
    const paraLines = []
    while (i < lines.length) {
      const t = lines[i].trim()
      if (
        !t ||
        isHorizontalRuleLine(t) ||
        isTableSeparatorLine(t) ||
        /^```/.test(t) ||
        /^#{1,6}\s+/.test(t) ||
        /^>\s?/.test(t) ||
        /^[-*+•]\s+/.test(t) ||
        /^\d{1,2}[.)、]\s+/.test(t) ||
        (t.startsWith('|') && t.split('|').length >= 3)
      ) {
        break
      }
      paraLines.push(t)
      i += 1
    }

    if (paraLines.length > 0) {
      for (const pLine of paraLines) {
        const segments = parseInlineSegments(pLine)
        const plain = segmentsToPlainText(segments)
        if (plain) {
          blocks.push({ type: 'paragraph', text: plain, segments })
        }
      }
    }
  }

  // Gentle sentence split when the entire reply collapsed to a single long plain paragraph
  if (blocks.length === 1 && blocks[0].type === 'paragraph') {
    const rawPara = String(blocks[0].text ?? '')
    if (rawPara.length > 72 && !String(rawText ?? '').includes('\n')) {
      const splitRaw = splitDensePlainProse(recovered)
      if (splitRaw.length > 1) {
        blocks.length = 0
        for (const piece of splitRaw) {
          const segments = parseInlineSegments(piece)
          const plain = segmentsToPlainText(segments)
          if (plain) {
            blocks.push({ type: 'paragraph', text: plain, segments })
          }
        }
      }
    }
  }

  const plainLines = []
  for (const b of blocks) {
    if (b.type === 'list') {
      for (const item of b.items) {
        plainLines.push(`${item.marker} ${item.text}`)
      }
    } else if (b.type === 'code') {
      const firstLine = String(b.text).split('\n')[0].trim()
      if (firstLine) plainLines.push(firstLine)
    } else if (typeof b.text === 'string' && b.text) {
      plainLines.push(b.text)
    }
  }

  return {
    blocks,
    plainLines,
    plainText: plainLines.join('\n')
  }
}

/**
 * Formats reply preview as clean, bounded multi-line plain text (no raw Markdown markers).
 * Ideal for compact previews and height estimation.
 * @param {string} rawText
 * @param {{ maxLines?: number, maxChars?: number }} [options]
 * @returns {string}
 */
export function formatReplyPreviewCompact(rawText, options = {}) {
  const maxLines = options.maxLines ?? 3
  const maxChars = options.maxChars ?? 180
  const parsed = parseReplyPreview(rawText)
  if (parsed.plainLines.length === 0) return ''

  const picked = parsed.plainLines.slice(0, maxLines)
  const out = []
  let used = 0
  for (let i = 0; i < picked.length; i += 1) {
    const line = picked[i]
    const sepLen = out.length > 0 ? 1 : 0
    if (used + sepLen + line.length <= maxChars) {
      out.push(line)
      used += sepLen + line.length
    } else {
      const remain = maxChars - used - sepLen
      if (remain >= 10) {
        out.push(`${line.slice(0, remain - 1).trimEnd()}…`)
      }
      break
    }
  }
  return out.join('\n')
}

/**
 * Formats reply preview as a single-line clean plain snippet (for chat picker subtitles, etc.).
 * @param {string} rawText
 * @param {number} [maxChars=90]
 * @returns {string}
 */
export function formatReplyPreviewInline(rawText, maxChars = 90) {
  const parsed = parseReplyPreview(rawText)
  if (parsed.plainLines.length === 0) return ''
  const cleanedParts = parsed.plainLines
    .map((line) => line.replace(/^•\s+/, '').trim())
    .filter(Boolean)
  const joined = cleanedParts.join(' · ').replace(/\s+/g, ' ').trim()
  if (joined.length <= maxChars) return joined
  return `${joined.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Truncates an HTML-rendered compact card preview strictly to at most `maxLines` structured entries
 * so canvas cards stay crisp and never overflow or overlap adjacent nodes.
 * @param {Array<Record<string, unknown>>} blocks
 * @param {number} maxLines
 * @returns {string}
 */
function renderCardPreviewHtml(blocks, maxLines) {
  /** @type {Array<{ kind: string, marker?: string, html: string }>} */
  const entries = []

  for (const b of blocks) {
    if (entries.length >= maxLines) break
    if (b.type === 'heading') {
      entries.push({ kind: 'heading', html: segmentsToHtml(b.segments) })
    } else if (b.type === 'paragraph') {
      entries.push({ kind: 'paragraph', html: segmentsToHtml(b.segments) })
    } else if (b.type === 'quote') {
      entries.push({ kind: 'quote', html: segmentsToHtml(b.segments) })
    } else if (b.type === 'code') {
      const firstLine = String(b.text).split('\n')[0].trim()
      if (firstLine) {
        entries.push({
          kind: 'code',
          html: `<code class="mv-rp-code">${escapeHtml(firstLine)}</code>`
        })
      }
    } else if (b.type === 'list') {
      for (const item of b.items) {
        if (entries.length >= maxLines) break
        entries.push({
          kind: 'list-item',
          marker: item.marker,
          html: segmentsToHtml(item.segments)
        })
      }
    }
  }

  if (entries.length === 0) return ''

  const count = entries.length
  const rows = entries.map((entry, idx) => {
    const clampClass =
      count === 1
        ? ' is-clamp-3'
        : count === 2
          ? idx === 0
            ? ' is-clamp-2'
            : ' is-clamp-1'
          : ' is-clamp-1'
    const iconPrefix = idx === 0 ? '<span class="mv-rp-card-icon" aria-hidden="true">💬</span>' : ''
    const markerHtml =
      entry.kind === 'list-item'
        ? `<span class="mv-rp-card-marker">${escapeHtml(entry.marker ?? '•')}</span>`
        : ''
    return `<div class="mv-rp-card-line is-${entry.kind}${clampClass}">${iconPrefix}${markerHtml}<span class="mv-rp-card-body">${entry.html}</span></div>`
  })

  return `<div class="mv-rp mv-rp-card">${rows.join('')}</div>`
}

/**
 * Renders structured, strictly XSS-safe HTML for the node's latest reply preview.
 * Supports three variants:
 * - `'drawer'` (default): full structured view with headings, paragraphs, lists, quotes, code blocks
 * - `'outline'`: concise structured view capped for wide outline rows
 * - `'card'`: height-bounded 3-line structured view for MindMap canvas cards
 *
 * @param {string} rawText
 * @param {{ variant?: 'drawer' | 'outline' | 'card', maxLines?: number, maxBlocks?: number, maxListItems?: number }} [options]
 * @returns {string}
 */
export function renderReplyPreviewHtml(rawText, options = {}) {
  const variant = options.variant ?? 'drawer'
  const parsed = parseReplyPreview(rawText)
  if (parsed.blocks.length === 0) return ''

  if (variant === 'card') {
    return renderCardPreviewHtml(parsed.blocks, options.maxLines ?? 3)
  }

  const maxBlocks = options.maxBlocks ?? (variant === 'outline' ? 4 : 16)
  const maxListItems = options.maxListItems ?? (variant === 'outline' ? 3 : 12)
  const htmlParts = []
  let emittedBlocks = 0

  for (const b of parsed.blocks) {
    if (emittedBlocks >= maxBlocks) break

    if (b.type === 'heading') {
      htmlParts.push(`<div class="mv-rp-heading">${segmentsToHtml(b.segments)}</div>`)
      emittedBlocks += 1
    } else if (b.type === 'paragraph') {
      htmlParts.push(`<p class="mv-rp-p">${segmentsToHtml(b.segments)}</p>`)
      emittedBlocks += 1
    } else if (b.type === 'quote') {
      htmlParts.push(`<blockquote class="mv-rp-quote">${segmentsToHtml(b.segments)}</blockquote>`)
      emittedBlocks += 1
    } else if (b.type === 'code') {
      const codeLines = String(b.text).split('\n')
      const maxCodeLines = variant === 'outline' ? 3 : 8
      const clipped =
        codeLines.length > maxCodeLines
          ? `${codeLines.slice(0, maxCodeLines).join('\n')}\n…`
          : String(b.text)
      htmlParts.push(`<pre class="mv-rp-codeblock"><code>${escapeHtml(clipped)}</code></pre>`)
      emittedBlocks += 1
    } else if (b.type === 'list') {
      const tag = b.ordered ? 'ol' : 'ul'
      const shown = b.items.slice(0, maxListItems)
      const liHtml = shown
        .map(
          (item) =>
            `<li class="mv-rp-li"><span class="mv-rp-marker">${escapeHtml(item.marker)}</span><span class="mv-rp-li-body">${segmentsToHtml(item.segments)}</span></li>`
        )
        .join('')
      htmlParts.push(`<${tag} class="mv-rp-list${b.ordered ? ' is-ordered' : ''}">${liHtml}</${tag}>`)
      emittedBlocks += 1
    }
  }

  return `<div class="mv-rp mv-rp-${variant}">${htmlParts.join('')}</div>`
}

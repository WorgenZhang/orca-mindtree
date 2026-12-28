export type ReplyPreviewVariant = 'drawer' | 'outline' | 'card'

export interface ReplyInlineSegment {
  type: 'text' | 'code' | 'link' | 'strong' | 'strong_em' | 'em' | 'del'
  text?: string
  url?: string
  segments?: ReplyInlineSegment[]
}

export interface ReplyListItem {
  marker: string
  text: string
  segments: ReplyInlineSegment[]
}

export type ReplyPreviewBlock =
  | { type: 'heading'; text: string; segments: ReplyInlineSegment[] }
  | { type: 'paragraph'; text: string; segments: ReplyInlineSegment[] }
  | { type: 'quote'; text: string; segments: ReplyInlineSegment[] }
  | { type: 'code'; text: string }
  | { type: 'list'; ordered: boolean; items: ReplyListItem[] }

export interface ParsedReplyPreview {
  blocks: ReplyPreviewBlock[]
  plainLines: string[]
  plainText: string
}

export function escapeHtml(text: unknown): string

export function recoverFlattenedMarkdown(rawText: string): string

export function parseInlineSegments(raw: string): ReplyInlineSegment[]

export function parseReplyPreview(rawText: string): ParsedReplyPreview

export function formatReplyPreviewCompact(
  rawText: string,
  options?: { maxLines?: number; maxChars?: number }
): string

export function formatReplyPreviewInline(rawText: string, maxChars?: number): string

export function renderReplyPreviewHtml(
  rawText: string,
  options?: {
    variant?: ReplyPreviewVariant
    maxLines?: number
    maxBlocks?: number
    maxListItems?: number
  }
): string

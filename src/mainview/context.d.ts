export interface ContextUiHost {
  api(path: string, options?: { noRetry?: boolean; body?: unknown }): Promise<any>
  notify(text: string, isError?: boolean): void
}
export interface DraftPicker {
  element: HTMLElement
  sources(): unknown[]
  pending(): boolean
}
export function createContextUi(host: ContextUiHost): {
  draftPicker(): DraftPicker
  panel(hooks: Record<string, () => unknown>): any
  changeEvidence(row: any, cites?: any[]): HTMLElement | null
  firstParagraphs(row: any, cites: any[] | undefined, changed: (parts: { id: string; text?: string }[]) => void): { element: HTMLElement }
}
export function zoneName(zone: string): string
export function formatAt(at: number | null | undefined, zone: string): string
export function toWall(at: number, zone: string): string
export const UNSAVED: string
export function pickText(pick?: { mode: string; count: number }): string
export function paragraphBadge(paragraph: any, audit?: any): string
export function rangeText(source: { mode: string; start?: number; end?: number; zone?: string }): string
export function actualText(card: any, zone: string): string
export function completenessText(card: any): string

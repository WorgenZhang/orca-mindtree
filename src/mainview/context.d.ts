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
}
export function zoneName(zone: string): string
export function formatAt(at: number | null | undefined, zone: string): string
export function toWall(at: number, zone: string): string
export function rangeText(source: { mode: string; start?: number; end?: number; zone?: string }): string
export function actualText(card: any, zone: string): string
export function completenessText(card: any): string

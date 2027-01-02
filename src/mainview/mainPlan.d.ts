import type { MindNode, MindTree } from '../core/types.ts'
export function escapeMainPlanHtml(value: unknown): string
export function getMainPlanDisplayConclusion(tree: MindTree, node: MindNode): string
export function hasMainPlanContent(tree: MindTree): boolean
export function renderMainPlanMarkdown(body: string): string
export interface MainPlanModalHost {
  doc: Document
  modal: HTMLElement
  api(path: string, options?: { body?: unknown; retry?: boolean }): Promise<any>
  openModal(title: string, body: HTMLElement, footer: HTMLElement[]): void
  closeModal(): void
  setCleanup(dispose: () => void): void
  applyState(payload: unknown): void
  getTree(id: string): MindTree | undefined
  toast(message: string, isError?: boolean, durationMs?: number): void
}
export function openMainPlanEditor(tree: MindTree, host: MainPlanModalHost): void
export function openMainExecutionModal(tree: MindTree, host: MainPlanModalHost): void

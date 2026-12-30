export function sizeText(bytes: number): string
export function deltaText(delta: { added: number; removed: number; changed: number; sources: number; moved?: number; blank?: true; batch?: true }): string
export function kindText(version: any): string
export function comparisonView(comparison: any): HTMLElement
export function createHistoryUi(host: any): { element: HTMLElement; show(tree: any, node: any, revision?: number): void }

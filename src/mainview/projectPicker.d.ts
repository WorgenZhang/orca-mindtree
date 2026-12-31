import type { ProjectSessionInfo, ProjectSessionPage } from '../core/types.ts'

export function createProjectPicker(
  input: HTMLInputElement,
  request: (scope: string) => Promise<ProjectSessionPage>,
  onChange: () => void,
  warn: (message: string) => void
): () => Promise<ProjectSessionInfo[] | null>

export function sameSession(a: ProjectSessionInfo | null, b: ProjectSessionInfo | null): boolean

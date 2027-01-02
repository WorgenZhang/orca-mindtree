import type { ProjectSessionInfo, ProjectSessionPage } from '../core/types.ts'

export interface ProjectPickerFetcher {
  (): Promise<ProjectSessionInfo[] | null>
  dispose(): void
}

export function createProjectPicker(
  input: HTMLInputElement,
  request: (scope: string) => Promise<ProjectSessionPage>,
  onChange: () => void,
  warn: (message: string) => void
): ProjectPickerFetcher

export function sameSession(a: ProjectSessionInfo | null, b: ProjectSessionInfo | null): boolean

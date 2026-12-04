import type { Artifact, Task } from './model'

export function artifactTitle(artifact: Artifact): string
export function latestTaskArtifacts<T extends { artifacts: Artifact[]; updatedAt?: string }>(tasks: readonly T[]): [T, Artifact][]
export function duplicateArtifactIds(task: Task): Set<string>
export function latestArtifacts<T extends { artifacts: Artifact[]; updatedAt?: string }>(tasks: readonly T[], includeExpired?: boolean): { artifact: Artifact; tasks: Set<T> }[]

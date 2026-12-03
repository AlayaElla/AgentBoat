import type { OrcaWorkerApi } from 'orca/worker';

export function cliBridge(orca: OrcaWorkerApi): { api: OrcaWorkerApi; start(): Promise<void>; stop(): void };
export function installedRequest(name: string, input: unknown): Promise<any>;

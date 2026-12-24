export const maxPacket: number;
export const endpoint: string;
export function archiveScope(scope: { environmentId: string; projectId: string; root: string }): Promise<string>;
export function seal(key: string, purpose: string, data: unknown): Promise<Uint8Array<ArrayBuffer>>;
export function unseal(key: string, purpose: string, data: Uint8Array): Promise<unknown>;

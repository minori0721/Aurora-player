interface Window {
    readonly webkitAudioContext?: typeof AudioContext;
}
interface ConnectionHints {
    readonly saveData?: boolean;
    readonly effectiveType?: string;
}
interface Navigator {
    readonly deviceMemory?: number;
    readonly connection?: ConnectionHints;
    readonly mozConnection?: ConnectionHints;
    readonly webkitConnection?: ConnectionHints;
}
declare module 'aurora:background-worker' { export const BACKGROUND_WORKER_SOURCE: string; }
declare module 'aurora:cloud-worker' { export const CLOUD_WORKER_SOURCE: string; }
declare module 'aurora:sync-worker' { export const SYNC_WORKER_SOURCE: string; }

// Shared by the Windows server's final pending-offer write and the broker.
export function tryInstallLock(installRoot: string): Promise<{ close(): Promise<void> } | null>;

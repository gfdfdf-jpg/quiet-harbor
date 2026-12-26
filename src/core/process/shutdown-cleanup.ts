export const SUBPROCESS_TERMINATION_TIMEOUT_MS = 6_000;
export const SHUTDOWN_CLEANUP_CONCURRENCY = 4;

export async function settleWithShutdownConcurrency<T>(
    items: readonly T[],
    worker: (item: T) => void | Promise<void>
): Promise<void> {
    let nextIndex = 0;
    const workerCount = Math.min(SHUTDOWN_CLEANUP_CONCURRENCY, items.length);
    const workers = Array.from({ length: workerCount }, async function () {
        while (nextIndex < items.length) {
            const item = items[nextIndex];
            nextIndex += 1;
            try {
                await worker(item);
            } catch (_error) {
                // Shutdown is best-effort; one failed cleanup must not starve the remaining queue.
            }
        }
    });
    await Promise.all(workers);
}

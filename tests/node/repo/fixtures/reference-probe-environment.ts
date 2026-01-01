// This deadline covers a complete native matrix cell, including both DELTA reviews.
// The injected failure and each real shell/ACL probe keep their own short timeouts.
export const recoveryCellTimeoutMs = process.platform === 'win32' ? 16 * 60_000 : 660_000;

/** Resource/ordering probes verify native evidence rather than nested coverage. */
export function referenceProbeEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    // Node restores a missing key from its own environment in spawn(). An
    // explicit empty value prevents that automatic coverage propagation.
    return { ...process.env, ...overrides, NODE_V8_COVERAGE: '' };
}

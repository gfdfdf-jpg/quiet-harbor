export interface ReleaseContractResult {
    passed: boolean;
    details: string[];
}

export function summarizeContractChecks(
    checks: ReadonlyArray<{ passed: boolean; detail: string }>
): ReleaseContractResult {
    return {
        passed: checks.every((check) => check.passed),
        details: checks.map((check) => `${check.detail}=${check.passed}`)
    };
}

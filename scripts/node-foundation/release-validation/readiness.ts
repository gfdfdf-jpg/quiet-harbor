import * as path from 'node:path';

import { getRepoRoot } from '../build';
import { validateCandidateReadiness, type CandidateReadinessRequest, type CandidateReadinessDependencies } from './candidate-readiness';
export { parseCandidateReadinessArgs } from './candidate-readiness';
import type { ReleaseContractResult } from './contract-checks';
import {
    checkFastReleaseValidationScript,
    checkPackageSurface,
    checkPackagedFiles,
    checkReleaseArchives,
    checkReleaseGate,
    checkReleaseValidationScript,
    checkSecuritySurface,
    checkTestShardScripts
} from './package-contract';
import { validateReleaseChecklist } from './release-checklist';
import {
    validateChangelogReleaseSection,
    validateReleaseTagAssignment,
    validateTrackedMarkdownLinks
} from './release-metadata';
import { validateSecurityCiBaselineContract } from './security-ci-contract';
import {
    getStringArray,
    getStringRecord,
    pushCheck,
    readPackageJsonObject,
    readTextFileIfExists
} from './shared';
import {
    validateTrustedPublishDocsContract,
    validateTrustedPublishWorkflowContract
} from './trusted-publish-contract';
import type { ReleaseReadinessCheck, ReleaseReadinessResult } from './types';

function validateCiRuntimeMatrixContract(repoRoot: string): ReleaseContractResult {
    const adapter = require(path.join(getRepoRoot(), 'scripts', 'manual-ci-evidence.cjs')) as {
        assertCiContract(root: string, checkScripts: boolean): void;
    };
    try {
        // The reviewed source digest binds authorization, matrix expansion, preparation,
        // action pins and lifecycle commands together, including the trusted selector.
        adapter.assertCiContract(repoRoot, false);
        return { passed: true, details: [
            'Manual-only exact-SHA CI contract verified; 22 required suite jobs plus authorization.',
            'Linux static/test jobs; Linux/Windows release; Linux/Windows/macOS lifecycle smoke; Node 24 and 26.'
        ] };
    } catch (error) {
        return { passed: false, details: [error instanceof Error ? error.message : 'CI contract verification failed.'] };
    }
}

function checkRuntimeStateDocs(repoRoot: string): ReleaseReadinessCheck {
    const cliReference = readTextFileIfExists(path.join(repoRoot, 'docs', 'cli-reference.md')) || '';
    const runMethods = readTextFileIfExists(path.join(repoRoot, 'docs', 'run-methods.md')) || '';
    const platformDocs = readTextFileIfExists(path.join(repoRoot, 'docs', 'node-platform-foundation.md')) || '';
    return {
        area: 'runtime-state',
        label: 'operator docs keep doctor, manifest validation, task-event timelines, derived-index recovery, and full-suite optimization guardrails visible',
        passed: cliReference.includes('garda doctor') &&
            cliReference.includes('garda gate validate-manifest') &&
            cliReference.includes('runtime/task-events/<task-id>.jsonl') &&
            runMethods.includes('gate validate-manifest') &&
            platformDocs.includes('cross-platform lifecycle smoke') &&
            platformDocs.includes('Full-suite optimization compatibility guardrails') &&
            platformDocs.includes('GARDA_NODE_FOUNDATION_TEST_SHARDS'),
        details: ['docs/cli-reference.md, docs/run-methods.md, docs/node-platform-foundation.md']
    };
}

function buildReleaseNotesInput(version: string | null): string[] {
    return [
        `Version: ${version || 'unknown'}`,
        'Validation command: npm run release:preflight',
        'Package proof: validate:release covers clean worktree, version parity, build, embedded bundle parity, quality, pack smoke, and final clean worktree.',
        `Readiness alignment: validate:release-readiness checks package, CI runtime matrix, runtime-state docs, security-document surface, npm Trusted Publishing workflow/docs, and the tracked Release ${version || 'unknown'} checklist before the full proof path.`,
        'Short smoke: test:release-smoke exercises task id parsing, task-event append integrity, next-step startup routing, and status and doctor formatting before the full proof path.',
        'Package smoke: npm run test:packaging remains an explicit validate:release step for pack, install, and CLI invoke proof.',
        'Update/runtime alignment: CI workflow is configured for setup, update git, doctor, and uninstall smoke across Linux, Windows, and macOS.',
        'Unused-symbol enforcement: quality includes typecheck:unused with --noUnusedLocals and --noUnusedParameters before lint, coverage, and production npm audit.',
        'Security/audit alignment: quality includes production npm audit and security/SBOM/threat-model docs are present in source, package files, and MANIFEST.',
        'Release-security baseline: readiness labels npm audit and gitleaks as blocking, OSV and SBOM as informational, and reports action-pinning plus update-source provenance policy without adding a duplicate security pipeline.',
        'Trusted Publishing path: explicitly dispatch .github/workflows/publish.yml from the matching v* tag for validate or stage-publish at the exact SHA. Validation requires complete CI and candidate-bound Security proof. Staging verifies the same-run tarball and Security evidence again before npm stage publish via OIDC in npm-release. npm-side staged approval with 2FA makes the package public. Local source checks do not prove hosted execution.',
        `Post-publish verification: confirm npm latest, package integrity/provenance visibility, and npx --yes garda-agent-orchestrator@${version || '<version>'} --version.`
    ];
}

function validateReleaseReadinessContracts(repoRoot: string): ReleaseReadinessResult {
    const normalizedRoot = path.resolve(repoRoot);
    const violations: string[] = [];
    const checks: ReleaseReadinessCheck[] = [];
    const addCheck = ({ area, label, passed, details }: ReleaseReadinessCheck): void => {
        pushCheck(checks, violations, area, label, passed, details);
    };
    const packageJson = readPackageJsonObject(normalizedRoot, violations);
    const scripts = getStringRecord(packageJson?.scripts);
    const packageFiles = getStringArray(packageJson?.files);
    const version = typeof packageJson?.version === 'string' ? packageJson.version : null;
    const manifestText = readTextFileIfExists(path.join(normalizedRoot, 'MANIFEST.md')) || '';

    addCheck(checkReleaseValidationScript(scripts));
    addCheck(checkPackageSurface(normalizedRoot, scripts, { name: packageJson?.name, version }));
    addCheck({
        area: 'release-tag',
        label: 'the target version is not assigned to another local Git commit',
        ...validateReleaseTagAssignment(normalizedRoot, version)
    });
    addCheck({
        area: 'changelog',
        label: 'CHANGELOG starts with one populated target section and preserves released history',
        ...validateChangelogReleaseSection(normalizedRoot, version)
    });
    addCheck({
        area: 'documentation-links',
        label: 'tracked Markdown documents contain no broken repository-relative links',
        ...validateTrackedMarkdownLinks(normalizedRoot)
    });
    addCheck(checkFastReleaseValidationScript(scripts));
    addCheck(checkReleaseGate(scripts));
    addCheck(checkReleaseArchives(scripts));
    addCheck(checkSecuritySurface(normalizedRoot, scripts, packageFiles, manifestText));
    addCheck(checkPackagedFiles(normalizedRoot, scripts, packageFiles, manifestText));
    addCheck(checkTestShardScripts(scripts));
    addCheck({
        area: 'ci',
        label: 'CI keeps release validation on Linux and Windows, Node 24 and Node 26 matrices, and lifecycle update smoke on all supported OS families',
        ...validateCiRuntimeMatrixContract(normalizedRoot)
    });
    addCheck({
        area: 'security-ci',
        label: 'existing release-security CI checks are present and labelled blocking or informational',
        ...validateSecurityCiBaselineContract(normalizedRoot)
    });
    addCheck({
        area: 'trusted-publish-workflow',
        label: 'npm Trusted Publishing workflow is manually authorized, stage-only, tokenless, and provenance-ready',
        ...validateTrustedPublishWorkflowContract(normalizedRoot)
    });
    addCheck({
        area: 'trusted-publish-docs',
        label: 'release docs document the manually authorized npm Trusted Publishing operator path',
        ...validateTrustedPublishDocsContract(normalizedRoot, version)
    });
    addCheck(checkRuntimeStateDocs(normalizedRoot));
    const { releaseChecklistItems, openReleaseChecklistItems, details } = validateReleaseChecklist(normalizedRoot, version);
    addCheck({
        area: 'release-blockers',
        label: `tracked Release ${version || 'unknown'} readiness checklist is complete`,
        passed: releaseChecklistItems.length > 0 && openReleaseChecklistItems.length === 0,
        details
    });

    return {
        repoRoot: normalizedRoot,
        version,
        passed: violations.length === 0,
        violations,
        checks,
        releaseChecklistItems,
        openReleaseChecklistItems,
        releaseNotesInput: buildReleaseNotesInput(version)
    };
}

export function validateReleaseReadiness(
    repoRoot: string, request?: CandidateReadinessRequest, dependencies?: CandidateReadinessDependencies
): ReleaseReadinessResult {
    const result = validateReleaseReadinessContracts(repoRoot);
    if (!request) return result;
    const candidate = validateCandidateReadiness(path.resolve(repoRoot), request, dependencies);
    if (!result.passed) candidate.decision = 'NO_GO';
    return { ...result, candidate, passed: result.passed && candidate.decision === 'GO',
        checks: [...result.checks, ...candidate.checks], violations: [...result.violations, ...candidate.violations] };
}

export function formatReleaseReadinessResult(result: ReleaseReadinessResult): string {
    const lines: string[] = [];

    lines.push(result.passed ? 'RELEASE_READINESS_OK' : 'RELEASE_READINESS_FAILED');
    lines.push(`ReleaseDecision: ${result.candidate?.decision || 'NOT_EVALUATED (static preflight only)'}`);
    if (result.candidate) lines.push(`TaskQueueSha256: ${result.candidate.taskQueueSha256 || 'unavailable'}`);
    lines.push(`RepoRoot: ${result.repoRoot}`);
    lines.push(`Version: ${result.version || 'unknown'}`);
    lines.push(`ReleaseChecklistItems: ${result.releaseChecklistItems.length}`);
    lines.push(`OpenReleaseChecklistItems: ${result.openReleaseChecklistItems.length === 0 ? 'none' : result.openReleaseChecklistItems.join('; ')}`);
    lines.push('Checklist:');
    for (const check of result.checks) {
        lines.push(`  [${check.passed ? 'x' : ' '}] ${check.area}: ${check.label}`);
        if (!check.passed) {
            for (const detail of check.details) {
                lines.push(`      - ${detail}`);
            }
        }
    }

    if (!result.passed) {
        lines.push('Violations:');
        for (const violation of result.violations) {
            lines.push(`- ${violation}`);
        }
    }

    lines.push('ReleaseNotesInput:');
    for (const entry of result.releaseNotesInput) {
        lines.push(`- ${entry}`);
    }

    return lines.join('\n');
}

export function runReleaseReadinessValidation(request?: CandidateReadinessRequest): ReleaseReadinessResult {
    const result = validateReleaseReadiness(getRepoRoot(), request);
    console.log(formatReleaseReadinessResult(result));
    if (!result.passed) {
        process.exit(1);
    }
    return result;
}

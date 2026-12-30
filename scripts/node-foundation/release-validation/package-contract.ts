import * as path from 'node:path';

import { RETIRED_PUBLIC_BUNDLE_ASSETS } from '../../../src/core/public-bundle-assets';
import { parsePackageSurfaceBaseline } from './package-surface-baseline';
import { PACKAGE_SURFACE_BASELINE_PATH } from './package-surface-types';
import {
    countOccurrences,
    fileExists,
    isGitTracked,
    manifestListsEvery,
    readTextFileIfExists
} from './shared';
import {
    FORBIDDEN_PUBLISHED_PACKAGE_SURFACE_ITEMS,
    PUBLISHED_PACKAGE_SURFACE_ITEMS,
    PUBLIC_PACKAGE_DOC_ITEMS,
    SECURITY_RELEASE_DOC_ITEMS,
    type ReleaseReadinessCheck
} from './types';

type PackageScripts = Readonly<Record<string, string>>;

interface PackageIdentity {
    name: unknown;
    version: string | null;
}

const REQUIRED_TEST_SHARD_SCRIPTS = Object.freeze([
    'test:unit',
    'test:gates',
    'test:cli',
    'test:lifecycle',
    'test:bin',
    'test:packaging',
    'test:sharded',
    'test:full'
]);

function canPublishForbiddenPackageRoot(entry: string): boolean {
    const normalizedEntry = entry
        .trim()
        .replace(/\\/g, '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');

    if (!normalizedEntry || normalizedEntry.startsWith('!')) {
        return false;
    }

    return (
        /[*?\[\]{}()]/.test(normalizedEntry) ||
        FORBIDDEN_PUBLISHED_PACKAGE_SURFACE_ITEMS.some(
            (forbiddenRoot) => normalizedEntry === forbiddenRoot || normalizedEntry.startsWith(`${forbiddenRoot}/`)
        )
    );
}

function composesReleaseValidation(script: string, qualityCommand: string): boolean {
    return Boolean(script) &&
        script.includes('npm run validate:version-parity') &&
        script.includes('npm run build') &&
        script.includes('npm run validate:embedded-bundle-parity') &&
        script.includes(qualityCommand) &&
        script.includes('npm run test:packaging') &&
        countOccurrences(script, 'npm run validate:clean-worktree') >= 2;
}

export function checkReleaseValidationScript(scripts: PackageScripts): ReleaseReadinessCheck {
    const validateRelease = scripts['validate:release'] || '';
    return {
        area: 'package',
        label: 'validate:release composes clean worktree, version parity, build, embedded parity, quality, pack smoke, and final clean worktree',
        passed: composesReleaseValidation(validateRelease, 'npm run quality'),
        details: [validateRelease || 'missing validate:release']
    };
}

export function checkFastReleaseValidationScript(scripts: PackageScripts): ReleaseReadinessCheck {
    const validateReleaseFast = scripts['validate:release:fast'] || '';
    return {
        area: 'package-fast',
        label: 'validate:release:fast composes clean worktree, version parity, build, embedded parity, fast quality, pack smoke, and final clean worktree',
        passed: composesReleaseValidation(validateReleaseFast, 'npm run quality:fast'),
        details: [validateReleaseFast || 'missing validate:release:fast']
    };
}

function readPackageSurfaceBaseline(repoRoot: string, identity: PackageIdentity): {
    valid: boolean;
    identityAligned: boolean;
    detail: string;
} {
    const baselinePath = path.join(repoRoot, PACKAGE_SURFACE_BASELINE_PATH);
    const baselineText = readTextFileIfExists(baselinePath);
    if (baselineText === null) {
        return { valid: false, identityAligned: false, detail: `missing ${PACKAGE_SURFACE_BASELINE_PATH}` };
    }
    try {
        const baseline = parsePackageSurfaceBaseline(JSON.parse(baselineText), baselinePath);
        return {
            valid: true,
            identityAligned: baseline.package.name === identity.name
                && baseline.package.version === identity.version,
            detail: `${baseline.package.name}@${baseline.package.version}: ${baseline.rationale}`
        };
    } catch (error: unknown) {
        return { valid: false, identityAligned: false, detail: error instanceof Error ? error.message : String(error) };
    }
}

export function checkPackageSurface(
    repoRoot: string,
    scripts: PackageScripts,
    identity: PackageIdentity
): ReleaseReadinessCheck {
    const validatePackageSurface = scripts['validate:package-surface'] || '';
    const releasePreflight = scripts['release:preflight'] || '';
    const packageSurfaceTests = scripts['test:packaging'] || '';
    const baseline = readPackageSurfaceBaseline(repoRoot, identity);
    return {
        area: 'package-surface',
        label: 'release preflight scores the deterministic packed surface against a tracked explicit baseline',
        passed: validatePackageSurface === 'node scripts/node-foundation/build-scripts.cjs validate-release.js package-surface' &&
            releasePreflight.endsWith('&& npm run validate:package-surface') &&
            packageSurfaceTests.includes('tests/node/packaging/package-surface.test.ts') &&
            baseline.valid &&
            baseline.identityAligned &&
            isGitTracked(repoRoot, PACKAGE_SURFACE_BASELINE_PATH),
        details: [
            `validate:package-surface=${validatePackageSurface || 'missing'}`,
            `test:packaging=${packageSurfaceTests || 'missing'}`,
            `baseline=${baseline.detail}`,
            `baselineIdentityAligned=${baseline.identityAligned}`,
            `baselineTracked=${isGitTracked(repoRoot, PACKAGE_SURFACE_BASELINE_PATH)}`
        ]
    };
}

export function checkReleaseGate(scripts: PackageScripts): ReleaseReadinessCheck {
    const validateReadiness = scripts['validate:release-readiness'] || '';
    const releaseSmoke = scripts['test:release-smoke'] || '';
    const validateRelease = scripts['validate:release'] || '';
    const releasePreflight = scripts['release:preflight'] || '';
    return {
        area: 'release-gate',
        label: 'release:preflight runs release readiness and short release smoke before release validation and package-surface scoring',
        passed: validateReadiness === 'node scripts/node-foundation/build-scripts.cjs validate-release.js release-readiness' &&
            releaseSmoke.includes('tests/node/core/task-ids.test.ts') &&
            releaseSmoke.includes('tests/node/gate-runtime/task-events-append.test.ts') &&
            releaseSmoke.includes('tests/node/gates/next-step/next-step-startup-routing.test.ts') &&
            releaseSmoke.includes('tests/node/validators/status.test.ts') &&
            releaseSmoke.includes('tests/node/validators/why-blocked.test.ts') &&
            releaseSmoke.includes('tests/node/validators/doctor-formatting.test.ts') &&
            !releaseSmoke.includes('tests/node/packaging/pack-smoke.test.ts') &&
            validateRelease.includes('npm run test:packaging') &&
            releasePreflight === 'npm run validate:release-readiness && npm run test:release-smoke && npm run validate:release && npm run validate:package-surface',
        details: [
            `validate:release-readiness=${validateReadiness || 'missing'}`,
            `test:release-smoke=${releaseSmoke || 'missing'}`,
            `validate:release=${validateRelease || 'missing'}`,
            `release:preflight=${releasePreflight || 'missing'}`
        ]
    };
}

export function checkReleaseArchives(scripts: PackageScripts): ReleaseReadinessCheck {
    const archiveSource = scripts['archive:source'] || '';
    const archiveEvidence = scripts['archive:evidence'] || '';
    return {
        area: 'release-archives',
        label: 'release handoff exposes separate source and evidence archive commands',
        passed: archiveSource === 'node scripts/node-foundation/build-scripts.cjs archive-release.js source' &&
            archiveEvidence === 'node scripts/node-foundation/build-scripts.cjs archive-release.js evidence',
        details: [
            `archive:source=${archiveSource || 'missing'}`,
            `archive:evidence=${archiveEvidence || 'missing'}`
        ]
    };
}

export function checkSecuritySurface(
    repoRoot: string,
    scripts: PackageScripts,
    packageFiles: readonly string[],
    manifestText: string
): ReleaseReadinessCheck {
    const quality = scripts.quality || '';
    const qualityFast = scripts['quality:fast'] || '';
    return {
        area: 'security',
        label: 'quality keeps unused-symbol enforcement, production audit, and security document surface aligned',
        passed: quality.includes('npm run typecheck:unused') &&
            qualityFast.includes('npm run typecheck:unused') &&
            scripts['typecheck:unused'] === 'tsc -p tsconfig.node-foundation.json --noEmit --pretty false --noUnusedLocals --noUnusedParameters' &&
            quality.includes('npm run audit:prod') &&
            scripts['audit:prod'] === 'npm audit --omit=dev' &&
            SECURITY_RELEASE_DOC_ITEMS.every((entry) => fileExists(repoRoot, entry)) &&
            SECURITY_RELEASE_DOC_ITEMS.every((entry) => packageFiles.includes(entry)) &&
            manifestListsEvery(manifestText, SECURITY_RELEASE_DOC_ITEMS),
        details: [
            quality || 'missing quality',
            `quality:fast=${qualityFast || 'missing'}`,
            `typecheck:unused=${scripts['typecheck:unused'] || 'missing'}`,
            `audit:prod=${scripts['audit:prod'] || 'missing'}`,
            `security_docs=${SECURITY_RELEASE_DOC_ITEMS.join(', ')}`
        ]
    };
}

export function checkPackagedFiles(
    repoRoot: string,
    scripts: PackageScripts,
    packageFiles: readonly string[],
    manifestText: string
): ReleaseReadinessCheck {
    const prepack = scripts.prepack || '';
    return {
        area: 'packaging',
        label: 'prepack and package files preserve clean-package, compiled-only runtime, and linked public-doc contracts',
        passed: prepack.includes('npm run validate:clean-worktree') &&
            prepack.includes('npm run build:publish-runtime') &&
            prepack.includes('node scripts/package-legacy-entrypoint-compat.cjs create') &&
            PUBLISHED_PACKAGE_SURFACE_ITEMS
                .concat(SECURITY_RELEASE_DOC_ITEMS)
                .concat(PUBLIC_PACKAGE_DOC_ITEMS)
                .every((entry) => packageFiles.includes(entry)) &&
            packageFiles.every((entry) => !canPublishForbiddenPackageRoot(entry)) &&
            PUBLIC_PACKAGE_DOC_ITEMS.every((entry) => fileExists(repoRoot, entry)) &&
            manifestListsEvery(manifestText, PUBLIC_PACKAGE_DOC_ITEMS.filter(entry => !RETIRED_PUBLIC_BUNDLE_ASSETS.includes(entry))),
        details: [prepack || 'missing prepack', `files=${packageFiles.join(', ') || 'missing'}`]
    };
}

export function checkTestShardScripts(scripts: PackageScripts): ReleaseReadinessCheck {
    const missingShardScripts = REQUIRED_TEST_SHARD_SCRIPTS.filter((name) => !scripts[name]);
    return {
        area: 'test-shards',
        label: 'focused test shard scripts are present in package.json for targeted validation',
        passed: missingShardScripts.length === 0,
        details: missingShardScripts.length === 0
            ? REQUIRED_TEST_SHARD_SCRIPTS.map((name) => `${name}: present`)
            : missingShardScripts.map((name) => `missing: ${name}`)
    };
}

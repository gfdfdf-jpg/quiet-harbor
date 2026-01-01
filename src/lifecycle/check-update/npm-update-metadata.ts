import { compareVersionStrings } from '../common';
import { createLifecycleDiagnosticError } from '../update/update-diagnostics';
import { parseNpmPackageSpec } from '../update/update-trust';
import type { ResolvedNpmUpdateSource, ResolveNpmUpdateSourceSpecOptions } from './check-update-types';
import { getErrorMessage, toObjectRecord } from './check-update-utils';
import { runNpmSync } from './npm-invocation';

function isExactNpmVersion(version: string | null): boolean {
    return typeof version === 'string'
        && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version.trim());
}

function selectNpmViewRecord(parsed: unknown, sourceReference: string, stdout: string): Record<string, unknown> {
    if (Array.isArray(parsed)) {
        const records = parsed
            .map((entry) => toObjectRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null);
        if (records.length === 0) {
            throw createLifecycleDiagnosticError({
                message: `npm metadata for update package '${sourceReference}' did not contain any usable version records.`,
                tool: 'npm',
                code: 'NPM_METADATA_INVALID',
                sourceReference,
                stdout
            });
        }

        const sorted = records
            .map((record) => ({
                record,
                version: String(record.version || '').trim()
            }))
            .sort((left, right) => compareVersionStrings(left.version, right.version));
        return sorted[sorted.length - 1].record;
    }

    const record = toObjectRecord(parsed);
    if (!record) {
        throw createLifecycleDiagnosticError({
            message: `npm metadata for update package '${sourceReference}' was ambiguous.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    return record;
}

function parseNpmViewJson(stdout: string, sourceReference: string): { version: string; integrity: string } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch (_error) {
        throw createLifecycleDiagnosticError({
            message: `Failed to parse npm metadata for update package '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    const record = selectNpmViewRecord(parsed, sourceReference, stdout);

    const version = String(record.version || '').trim();
    const integrity = String(record['dist.integrity'] || '').trim();
    if (!version || !isExactNpmVersion(version)) {
        throw createLifecycleDiagnosticError({
            message: `npm metadata did not resolve an exact version for update package '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    if (!integrity) {
        throw createLifecycleDiagnosticError({
            message: `npm metadata did not include dist.integrity for update package '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    return { version, integrity };
}

export function resolveNpmUpdateSourceSpec(
    requestedSpec: string,
    options: ResolveNpmUpdateSourceSpecOptions = {}
): ResolvedNpmUpdateSource {
    const requested = String(requestedSpec || '').trim();
    const parsed = parseNpmPackageSpec(requested);
    if (!parsed || !parsed.name) {
        return {
            requestedSpec: requested,
            exactSpec: requested,
            packageName: null,
            version: null,
            integrity: null,
            resolutionMode: 'direct'
        };
    }

    const exactRequested = isExactNpmVersion(parsed.version);
    const lookupSpec = parsed.version ? `${parsed.name}@${parsed.version}` : parsed.name;
    const sourceReference = String(options.sourceReference || lookupSpec);
    const viewRunner = options.viewRunner || ((args: string[]) => runNpmSync(args));
    const viewResult = viewRunner(['view', lookupSpec, 'version', 'dist.integrity', '--json']);
    const detailText = viewResult.error ? getErrorMessage(viewResult.error) : '';
    if (viewResult.error || viewResult.status !== 0) {
        throw createLifecycleDiagnosticError({
            message: `Failed to resolve update package '${lookupSpec}' to an exact npm version.`,
            tool: 'npm',
            code: 'NPM_METADATA_UNAVAILABLE',
            sourceReference,
            stderr: viewResult.stderr,
            stdout: viewResult.stdout,
            detailText
        });
    }

    const stdout = String(viewResult.stdout || '').trim();
    if (!stdout) {
        throw createLifecycleDiagnosticError({
            message: `npm metadata was empty for update package '${lookupSpec}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_EMPTY',
            sourceReference
        });
    }

    const metadata = parseNpmViewJson(stdout, sourceReference);
    if (exactRequested && parsed.version !== metadata.version) {
        throw createLifecycleDiagnosticError({
            message: `npm metadata version '${metadata.version}' did not match requested update package version '${parsed.version}' for '${lookupSpec}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    return {
        requestedSpec: requested,
        exactSpec: `${parsed.name}@${metadata.version}`,
        packageName: parsed.name,
        version: metadata.version,
        integrity: metadata.integrity,
        resolutionMode: exactRequested ? 'explicit_exact' : 'resolved'
    };
}

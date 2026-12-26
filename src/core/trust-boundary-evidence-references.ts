import * as fs from 'node:fs';
import * as path from 'node:path';
import { declaresAssertiveNamedTestCase } from './test-case-declaration';
import type {
    TrustBoundaryMatrixAssessmentOptions,
    TrustBoundaryMatrixEntry,
    TrustBoundarySourceEvidence
} from './trust-boundary-analysis';
import {
    MAX_BOUNDARY_SOURCE_REFERENCES as MAX_DECLARED_BOUNDARY_REFERENCES,
    MAX_BOUNDARY_SOURCE_BYTES as MAX_DECLARED_BOUNDARY_SOURCE_BYTES,
    caseSourceCorrection,
    containsCaseIdentifier,
    decodeBoundarySource,
    isValidBoundaryCaseId
} from './trust-boundary-source-evidence';

export function parseTestEvidenceReference(value: string): { evidenceFile: string; testName: string } | null {
    const separatorIndex = value.indexOf('#');
    if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
        return null;
    }
    return {
        evidenceFile: value.slice(0, separatorIndex),
        testName: value.slice(separatorIndex + 1)
    };
}

/** Returns the violation of one path#test reference; a malformed reference is already reported by normalization. */
function getTestEvidenceReferenceViolation(
    evidenceReference: string,
    resolvedRepoRoot: string,
    repoRealPath: string
): string | null {
    const parsed = parseTestEvidenceReference(evidenceReference);
    if (!parsed) {
        return null;
    }
    const { evidenceFile, testName } = parsed;
    const segments = evidenceFile.split('/').filter(Boolean);
    const isRelative = !path.isAbsolute(evidenceFile)
        && !/^[a-z]:/iu.test(evidenceFile)
        && !segments.includes('..');
    const isTestPath = segments.some((segment) => /^(?:tests?|__tests__)$/iu.test(segment));
    if (!isRelative || !isTestPath) {
        return 'must reference an in-repository test file.';
    }
    const resolvedEvidencePath = path.resolve(resolvedRepoRoot, evidenceFile);
    if (!isStrictlyInside(resolvedRepoRoot, resolvedEvidencePath)) {
        return 'must reference an in-repository test file.';
    }
    try {
        fs.lstatSync(resolvedEvidencePath);
        const evidenceRealPath = fs.realpathSync.native(resolvedEvidencePath);
        if (!isStrictlyInside(repoRealPath, evidenceRealPath)) {
            return 'must not escape the repository through a symlink or junction.';
        }
        if (!fs.statSync(evidenceRealPath).isFile()) {
            return 'must reference an existing test file.';
        }
        const source = decodeBoundarySource(fs.readFileSync(evidenceRealPath));
        return declaresAssertiveNamedTestCase(source, testName, evidenceFile)
            ? null
            : 'must reference an exact declared it/test case name with a direct assertion statement outside conditional control flow or a nested callback.';
    } catch {
        return 'must reference an existing test file.';
    }
}

function isStrictlyInside(directory: string, candidate: string): boolean {
    const relativePath = path.relative(directory, candidate);
    return Boolean(relativePath) && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

export function validateTrustBoundaryEvidenceFiles(
    matrix: readonly TrustBoundaryMatrixEntry[],
    repoRoot: string,
    violations: string[]
): void {
    const resolvedRepoRoot = path.resolve(repoRoot);
    let repoRealPath: string;
    try {
        repoRealPath = fs.realpathSync.native(resolvedRepoRoot);
    } catch {
        violations.push(`trust_boundary_matrix evidence repository root is unavailable: ${resolvedRepoRoot}.`);
        return;
    }
    for (const [boundaryIndex, boundary] of matrix.entries()) {
        for (const [negativePathIndex, negativePath] of boundary.negative_paths.entries()) {
            for (const [evidenceIndex, evidenceReference] of negativePath.evidence_files.entries()) {
                const violation = getTestEvidenceReferenceViolation(evidenceReference, resolvedRepoRoot, repoRealPath);
                if (violation) {
                    violations.push(
                        `trust_boundary_matrix[${boundaryIndex}].negative_paths[${negativePathIndex}].evidence_files[${evidenceIndex}] ${violation}`
                    );
                }
            }
        }
    }
}

export function readDeclaredBoundarySources(matrix: readonly TrustBoundaryMatrixEntry[],
    options: TrustBoundaryMatrixAssessmentOptions, violations: string[], syntaxViolations: string[]): TrustBoundarySourceEvidence[] {
    const facts: TrustBoundarySourceEvidence[] = [];
    const declaredTargets = options.recipeTargets;
    if (!options.repoRoot || !Array.isArray(declaredTargets) || !Array.isArray(options.sourceIdentities)
        || declaredTargets.length > MAX_DECLARED_BOUNDARY_REFERENCES
        || options.sourceIdentities.length > MAX_DECLARED_BOUNDARY_REFERENCES) {
        violations.push('Declared boundary evidence requires a repository root and bounded target/source identities.');
        return facts;
    }
    if (options.syntaxAdapter !== undefined && options.syntaxAdapter !== 'javascript-test') {
        violations.push('Unsupported optional boundary syntax adapter.'); return facts;
    }
    const references = [...new Set(matrix.flatMap(boundary => boundary.negative_paths.flatMap(negative => negative.evidence_files)))];
    if (references.length > MAX_DECLARED_BOUNDARY_REFERENCES) { violations.push('Declared boundary evidence exceeds the reference bound.'); return facts; }
    let remainingBytes = MAX_DECLARED_BOUNDARY_SOURCE_BYTES;
    for (const reference of references) {
        try {
            const parsed = parseTestEvidenceReference(reference);
            if (!parsed) throw new Error('Declared evidence requires source#opaque-case-id');
            const targets = declaredTargets.filter(target => target.source === parsed.evidenceFile && target.id === parsed.testName);
            if (!isValidBoundaryCaseId(parsed.testName)) {
                violations.push(caseSourceCorrection(parsed.evidenceFile, parsed.testName,
                    targets.length === 1 ? targets[0].selector : undefined));
                continue;
            }
            const identities = options.sourceIdentities.filter(identity => identity.path === parsed.evidenceFile);
            if (targets.length !== 1 || identities.length !== 1 || !String(targets[0].selector || '').trim())
                throw new Error('Declared evidence requires one exact target and bound source identity');
            // Legacy detached syntax inspection does not require recipe identity infrastructure.
            const { readValidationFile } = require('./project-validation-identity') as typeof import('./project-validation-identity');
            const file = readValidationFile(options.repoRoot, parsed.evidenceFile, remainingBytes), expected = identities[0];
            remainingBytes -= file.identity.size;
            if (expected.sha256 !== file.identity.sha256 || expected.size !== file.identity.size || expected.identity !== file.identity.identity)
                throw new Error('Declared boundary source identity changed');
            const sourceText = decodeBoundarySource(file.bytes);
            if (!containsCaseIdentifier(sourceText, parsed.testName)) {
                violations.push(caseSourceCorrection(parsed.evidenceFile, parsed.testName, targets[0].selector));
                continue;
            }
            const syntaxStatus = options.syntaxAdapter === 'javascript-test'
                ? (declaresAssertiveNamedTestCase(sourceText, targets[0].selector, parsed.evidenceFile)
                    ? 'ASSERTIVE_DECLARATION' : 'REJECTED') : 'UNRESOLVED';
            facts.push({ source_identity: file.identity, case_id: parsed.testName, selector: targets[0].selector,
                syntax_status: syntaxStatus });
            if (syntaxStatus === 'REJECTED') syntaxViolations.push(`Optional JS syntax rejects a disabled, inert or undeclared assertive case: ${reference}`);
        } catch (error) { violations.push(`Declared boundary source rejected (${reference}): ${String(error)}`); }
    }
    return facts;
}

/** Stabilize the legacy declared-source reader's fixed lazy code edge before capture. */
export function prepareDeclaredBoundarySourceModules(): void {
    require('./project-validation-identity');
}

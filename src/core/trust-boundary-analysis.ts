import { createHash } from 'node:crypto';
import type { ValidationFileIdentity, ValidationTarget } from './project-validation-contract';
import {
    parseTestEvidenceReference,
    readDeclaredBoundarySources,
    validateTrustBoundaryEvidenceFiles
} from './trust-boundary-evidence-references';
import {
    caseSourceCorrection,
    isValidBoundaryCaseId,
    readBoundarySourceEvidence
} from './trust-boundary-source-evidence';

export { prepareDeclaredBoundarySourceModules } from './trust-boundary-evidence-references';

export const TRUST_BOUNDARY_ANALYSIS_RULE_ID = 'wrong_input_handling';
export const TRUST_BOUNDARY_ANALYSIS_RULE_TITLE = 'Handling of wrong or outdated input and state';
/** The id and title of the same rule in earlier releases. Installed configs and recorded checklists may still hold them. */
export const EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_ID = 'trust_boundary_adversarial_analysis';
export const EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_TITLE = 'Trust-boundary and adversarial-path analysis';

/** The current id of a quality-check rule, also for one that was recorded or configured under an earlier id. */
export function normalizeQualityCheckRuleId(value: unknown): string {
    const id = String(value || '').trim().toLowerCase();
    return id === EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_ID ? TRUST_BOUNDARY_ANALYSIS_RULE_ID : id;
}

const CALLBACK_ERA_RULE_PROMPT =
    'For security, authorization, protected-control-plane, recovery, evidence, or artifact-trust changes, provide a compact trust_boundary_matrix. Name every trust boundary and record its authority source, mutable inputs, immutable or integrity-bound evidence, canonical reconstruction, TOCTOU or replay behavior, and targeted negative paths with test evidence. Every negative-path evidence_files entry must use path#exact test name, scenario must equal that declared test name, and the named test callback must contain a direct assertion statement outside conditional control flow or a nested callback. Happy-path evidence alone is not sufficient.';
const CASE_SELECTOR_RULE_PROMPT =
    'For security, authorization, protected-control-plane, recovery, evidence, or artifact-trust changes, provide a compact trust_boundary_matrix. Name every trust boundary and record its authority source, mutable inputs, immutable or integrity-bound evidence, canonical reconstruction, TOCTOU or replay behavior, and targeted negative paths with test evidence. Cite each negative-path source as path#case selector (or path#target-id for a declared command). Selectors are opaque project identities; scenarios and expected behavior may use the project language. Bind the actual contained source, current native execution and output to independent per-case semantic review. A source reference or successful process exit alone does not prove an assertion exists or ran. Happy-path evidence alone is not sufficient.';
/** Prompts earlier releases shipped. An installed config that still holds one gets the current text; a project's own text stays. */
export const EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS: readonly string[] = Object.freeze([CALLBACK_ERA_RULE_PROMPT, CASE_SELECTOR_RULE_PROMPT]);
export const TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT =
    'For changes to security, authorization, protected control files, recovery, evidence or stored artifacts: read the changed code and its tests. Does the code check the data it receives, and what does it do when the data is missing, wrong, repeated, outdated or belongs to someone else? Answer in a compact trust_boundary_matrix with one entry for every trust boundary, a place where the code accepts input or stored state that it did not create itself. Record its authority source, mutable inputs, immutable or integrity-bound evidence, canonical reconstruction, what happens when the data changes after the check or arrives twice (toctou_replay), and the project tests that give it such data and show that it refuses the data or recovers (negative_paths). '
    + 'Cite each negative-path source as path#case selector (or path#target-id for a declared command). Selectors are opaque project identities; scenarios and expected behavior may use the project language. Bind the actual contained source, current native execution and output to independent per-case semantic review. A source reference or successful process exit alone does not prove an assertion exists or ran. Happy-path evidence alone is not sufficient.';

/** One filled entry for ordinary code, shown with the question. */
export const TRUST_BOUNDARY_MATRIX_EXAMPLE = Object.freeze([{
    boundary_id: 'order-line',
    boundary: 'parseOrderLine reads the order line a client sends',
    authority_source: 'src/orders/parse-order-line.ts',
    mutable_inputs: ['sku', 'quantity'],
    integrity_evidence: ['quantity must be a whole number above zero'],
    canonical_reconstruction: 'the order line is built only from the checked values',
    toctou_replay: 'no stored state is read; the same line always gives the same result',
    negative_paths: [{
        kind: 'invalid',
        scenario: 'rejects an invalid negative quantity',
        expected_behavior: 'the parser rejects the line with an error and creates no order',
        evidence_files: ['tests/orders/parse-order-line.test.ts#rejects an invalid negative quantity']
    }]
}]);

/** The kinds offered to the agent. */
export const TRUST_BOUNDARY_NEGATIVE_PATH_KINDS = Object.freeze([
    'invalid',
    'replaced',
    'missing',
    'foreign',
    'stale',
    'other'
] as const);
/** Still read in matrices that were recorded before the kind was renamed to `invalid`. */
const EARLIER_NEGATIVE_PATH_KIND = 'forged';

export type TrustBoundaryNegativePathKind = typeof TRUST_BOUNDARY_NEGATIVE_PATH_KINDS[number] | typeof EARLIER_NEGATIVE_PATH_KIND;

const WRONG_INPUT_SCENARIO_PATTERN =
    /\b(?:adversarial|invalid|malformed|forged|replaced|missing|foreign|stale|tamper(?:ed|ing)?|unauthori[sz]ed|denied|rejected|outside|escape|traversal|symlink|replay|toctou|race|duplicate|mismatch|untrusted|corrupt(?:ed|ion)?|fail(?:s|ed|ure)?|reject(?:s|ed)?|block(?:s|ed)?|prevent(?:s|ed)?)\b/i;
const FAIL_CLOSED_BEHAVIOR_PATTERN =
    /\b(?:reject(?:s|ed)?|fail(?:s|ed|ure)?(?:[-\s]?closed)?|block(?:s|ed)?|deny|denies|denied|prevent(?:s|ed)?|refuse(?:s|d)?|preserve(?:s|d)?|recover(?:s|ed|y)?|retry|restart|stop(?:s|ped)?|ignore(?:s|d)?|quarantine(?:s|d)?|invalidate(?:s|d)?|error)\b/i;

export const TRUST_BOUNDARY_SENSITIVE_CHANGED_FILE_REGEXES = Object.freeze([
    '(^|/)(?:src|bin|scripts|config|template)/.*(?:auth|authori[sz]ation|permission|access|security|protected|recovery|evidence|artifact|trust|integrity|receipt|provenance|review(?:er)?-(?:context|finding|result|receipt|routing|launch|invocation|output|cycle|trust|evidence|identity|attestation)|required-review|completion|task-audit|task-mode|operator-confirmation|hash|signature|token|secret).*(?:\\.(?:ts|tsx|js|mjs|cjs|json|ya?ml|md)|$)',
    '(^|/)(?:AGENTS\\.md|template/docs/agent-rules/(?:00-core|70-security|80-task-workflow)\\.md)$',
    '(^|/)(?:garda-agent-orchestrator/(?:live|template)|template)/config/workflow-config\\.json$'
] as const);

export interface TrustBoundaryNegativePath {
    kind: TrustBoundaryNegativePathKind;
    scenario: string;
    expected_behavior: string;
    evidence_files: string[];
}

export interface TrustBoundaryMatrixEntry {
    boundary_id: string;
    boundary: string;
    authority_source: string;
    mutable_inputs: string[];
    integrity_evidence: string[];
    canonical_reconstruction: string;
    toctou_replay: string;
    negative_paths: TrustBoundaryNegativePath[];
}

export interface TrustBoundaryMatrixAssessment {
    matrix: TrustBoundaryMatrixEntry[];
    matrix_sha256: string;
    violations: string[];
    structural_status?: 'BOUND' | 'INVALID';
    semantic_status?: 'PENDING_INDEPENDENT_REVIEW';
    source_evidence?: TrustBoundarySourceEvidence[];
}

export interface TrustBoundarySourceEvidence {
    source_identity: ValidationFileIdentity;
    case_id: string;
    selector: string;
    syntax_status: 'UNRESOLVED' | 'REJECTED' | 'ASSERTIVE_DECLARATION';
}

export interface TrustBoundaryAnalysisApplicability {
    required: boolean;
    reasons: string[];
}

export interface TrustBoundaryMatrixAssessmentOptions {
    repoRoot?: string | null;
    recipeTargets?: readonly ValidationTarget[];
    sourceIdentities?: readonly ValidationFileIdentity[];
    syntaxAdapter?: 'javascript-test';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeText(value: unknown): string {
    return String(value || '').trim();
}

function normalizeTextArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return [...new Set(value.map(normalizeText).filter(Boolean))];
}

function normalizeChangedFile(value: unknown): string {
    return normalizeText(value).replace(/\\/g, '/');
}

function normalizeTestEvidenceReference(value: unknown): string {
    const normalized = normalizeText(value);
    const separatorIndex = normalized.indexOf('#');
    if (separatorIndex < 0) {
        return normalizeChangedFile(normalized);
    }
    const evidenceFile = normalizeChangedFile(normalized.slice(0, separatorIndex));
    const testName = normalizeText(normalized.slice(separatorIndex + 1));
    return `${evidenceFile}#${testName}`;
}

function matchesSensitiveChangedFile(changedFile: string): boolean {
    return TRUST_BOUNDARY_SENSITIVE_CHANGED_FILE_REGEXES.some((pattern) => (
        new RegExp(pattern, 'i').test(changedFile)
    ));
}

function normalizeNegativePath(
    value: unknown,
    boundaryIndex: number,
    pathIndex: number,
    violations: string[],
    structuralOnly = false
): TrustBoundaryNegativePath | null {
    const label = `trust_boundary_matrix[${boundaryIndex}].negative_paths[${pathIndex}]`;
    if (!isRecord(value)) {
        violations.push(`${label} must be an object.`);
        return null;
    }
    const kind = normalizeText(value.kind).toLowerCase() as TrustBoundaryNegativePathKind;
    const scenario = normalizeText(value.scenario);
    const expectedBehavior = normalizeText(value.expected_behavior ?? value.expectedBehavior);
    const evidenceFiles = normalizeTextArray(value.evidence_files ?? value.evidenceFiles)
        .map(normalizeTestEvidenceReference);
    if (kind !== EARLIER_NEGATIVE_PATH_KIND && !TRUST_BOUNDARY_NEGATIVE_PATH_KINDS.includes(kind)) {
        violations.push(`${label}.kind must be one of ${TRUST_BOUNDARY_NEGATIVE_PATH_KINDS.join(', ')}.`);
    }
    if (!scenario) {
        violations.push(`${label}.scenario must name the wrong-input case.`);
    } else if (!structuralOnly && kind === 'other' && !WRONG_INPUT_SCENARIO_PATTERN.test(scenario)) {
        violations.push(`${label}.scenario for kind 'other' must identify a concrete wrong-input or failure case.`);
    }
    if (!expectedBehavior) {
        violations.push(`${label}.expected_behavior must state the fail-closed or recovery behavior.`);
    } else if (!structuralOnly && !FAIL_CLOSED_BEHAVIOR_PATTERN.test(expectedBehavior)) {
        violations.push(`${label}.expected_behavior must state the fail-closed or recovery action.`);
    }
    if (evidenceFiles.length === 0) {
        violations.push(`${label}.evidence_files must cite at least one targeted test or evidence file.`);
    }
    for (const [evidenceIndex, evidenceReference] of evidenceFiles.entries()) {
        const evidenceLabel = `${label}.evidence_files[${evidenceIndex}]`;
        const parsed = parseTestEvidenceReference(evidenceReference);
        if (!parsed) {
            violations.push(`${evidenceLabel} must use path#exact test name.`);
            if (evidenceReference.endsWith('#') && evidenceReference.length > 1)
                violations.push(caseSourceCorrection(evidenceReference.slice(0, -1), ''));
            continue;
        }
        if (!structuralOnly && !isValidBoundaryCaseId(parsed.testName)) {
            violations.push(caseSourceCorrection(parsed.evidenceFile, parsed.testName));
            continue;
        }
        if (!structuralOnly && parsed.testName !== scenario) {
            violations.push(`${evidenceLabel} test name must exactly equal ${label}.scenario.`);
        }
        if (!structuralOnly && kind !== 'other' && !parsed.testName.toLowerCase().includes(kind)) {
            violations.push(`${evidenceLabel} test name must identify the '${kind}' case.`);
        }
    }
    return {
        kind,
        scenario,
        expected_behavior: expectedBehavior,
        evidence_files: evidenceFiles
    };
}

function normalizeBoundaryEntry(
    value: unknown,
    index: number,
    violations: string[],
    structuralOnly = false
): TrustBoundaryMatrixEntry | null {
    const label = `trust_boundary_matrix[${index}]`;
    if (!isRecord(value)) {
        violations.push(`${label} must be an object.`);
        return null;
    }
    const boundaryId = normalizeText(value.boundary_id ?? value.boundaryId);
    const boundary = normalizeText(value.boundary ?? value.name);
    const authoritySource = normalizeText(value.authority_source ?? value.authoritySource);
    const mutableInputs = normalizeTextArray(value.mutable_inputs ?? value.mutableInputs);
    const integrityEvidence = normalizeTextArray(
        value.integrity_evidence ?? value.integrityEvidence ?? value.immutable_evidence
    );
    const canonicalReconstruction = normalizeText(
        value.canonical_reconstruction ?? value.canonicalReconstruction
    );
    const toctouReplay = normalizeText(value.toctou_replay ?? value.toctouReplay);
    const rawNegativePaths = Array.isArray(value.negative_paths ?? value.negativePaths)
        ? value.negative_paths ?? value.negativePaths
        : [];
    const negativePaths = (rawNegativePaths as unknown[])
        .map((entry, pathIndex) => normalizeNegativePath(entry, index, pathIndex, violations, structuralOnly))
        .filter((entry): entry is TrustBoundaryNegativePath => entry !== null);

    if (!boundaryId) violations.push(`${label}.boundary_id is required.`);
    if (!boundary) violations.push(`${label}.boundary must name the trust boundary.`);
    if (!authoritySource) violations.push(`${label}.authority_source is required.`);
    if (mutableInputs.length === 0) violations.push(`${label}.mutable_inputs must not be empty.`);
    if (integrityEvidence.length === 0) violations.push(`${label}.integrity_evidence must not be empty.`);
    if (!canonicalReconstruction) violations.push(`${label}.canonical_reconstruction is required.`);
    if (!toctouReplay) violations.push(`${label}.toctou_replay is required.`);
    if (negativePaths.length === 0) {
        violations.push(`${label}.negative_paths must contain at least one wrong-input case.`);
    }
    return {
        boundary_id: boundaryId,
        boundary,
        authority_source: authoritySource,
        mutable_inputs: mutableInputs,
        integrity_evidence: integrityEvidence,
        canonical_reconstruction: canonicalReconstruction,
        toctou_replay: toctouReplay,
        negative_paths: negativePaths
    };
}

function normalizeTrustBoundaryMatrix(value: unknown, structuralOnly: boolean) {
    const violations: string[] = [];
    const source = Array.isArray(value) ? value : [];
    if (!Array.isArray(value) || source.length === 0) {
        violations.push('trust_boundary_matrix must contain at least one named trust boundary.');
    }
    const matrix = source
        .map((entry, index) => normalizeBoundaryEntry(entry, index, violations, structuralOnly))
        .filter((entry): entry is TrustBoundaryMatrixEntry => entry !== null);
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const entry of matrix) {
        const normalizedId = entry.boundary_id.toLowerCase();
        const normalizedName = entry.boundary.toLowerCase();
        if (normalizedId && seenIds.has(normalizedId)) {
            violations.push(`Duplicate trust boundary id '${entry.boundary_id}'.`);
        }
        if (normalizedName && seenNames.has(normalizedName)) {
            violations.push(`Duplicate trust boundary name '${entry.boundary}'.`);
        }
        seenIds.add(normalizedId);
        seenNames.add(normalizedName);
    }
    const canonicalMatrix = JSON.stringify(matrix);
    return {
        matrix,
        matrix_sha256: createHash('sha256').update(canonicalMatrix, 'utf8').digest('hex'),
        violations
    };
}

export function assessTrustBoundaryMatrix(
    value: unknown,
    options: TrustBoundaryMatrixAssessmentOptions = {}
): TrustBoundaryMatrixAssessment {
    const syntaxViolations: string[] = [];
    const structuralOnly = options.recipeTargets !== undefined || options.sourceIdentities !== undefined || options.syntaxAdapter !== undefined;
    const assessment = normalizeTrustBoundaryMatrix(value, structuralOnly);
    const { matrix, violations } = assessment;
    const sourceEvidence = structuralOnly ? readDeclaredBoundarySources(matrix, options, violations, syntaxViolations) : undefined;
    if (!structuralOnly && options.repoRoot) {
        validateTrustBoundaryEvidenceFiles(matrix, options.repoRoot, violations);
    }
    return {
        ...assessment,
        violations: [...new Set([...violations, ...syntaxViolations])],
        ...(structuralOnly ? { structural_status: violations.length ? 'INVALID' as const : 'BOUND' as const,
            semantic_status: 'PENDING_INDEPENDENT_REVIEW' as const, source_evidence: sourceEvidence } : {})
    };
}

/** Normalize references before any source binding can be assessed. */
export function prepareBoundTrustBoundaryMatrix(value: unknown) {
    const assessment = normalizeTrustBoundaryMatrix(value, true);
    const references = [...new Set(assessment.matrix.flatMap(entry => entry.negative_paths
        .flatMap(negative => negative.evidence_files)))].flatMap(reference => {
        const parsed = parseTestEvidenceReference(reference);
        return parsed ? [{ filePath: parsed.evidenceFile, caseId: parsed.testName }] : [];
    });
    return { assessment, references };
}

export function assessBoundTrustBoundaryMatrix(value: unknown, options: {
    repoRoot: string; expectedSources?: readonly ValidationFileIdentity[];
    selectorForRefusal?: (source: string, caseId: string) => string | undefined;
}): TrustBoundaryMatrixAssessment & { source_bindings_sha256: string } {
    const { assessment, references } = prepareBoundTrustBoundaryMatrix(value);
    const { sourceEvidence, violations } = readBoundarySourceEvidence({
        repoRoot: options.repoRoot, expectedSources: options.expectedSources,
        selectorForRefusal: options.selectorForRefusal, references
    });
    const allViolations = [...new Set([...assessment.violations, ...violations])];
    return {
        ...assessment, violations: allViolations,
        structural_status: allViolations.length ? 'INVALID' : 'BOUND',
        semantic_status: 'PENDING_INDEPENDENT_REVIEW', source_evidence: sourceEvidence,
        source_bindings_sha256: createHash('sha256').update(JSON.stringify({
            matrix_sha256: assessment.matrix_sha256, source_evidence: sourceEvidence
        })).digest('hex')
    };
}

export function assessTrustBoundaryAnalysisApplicability(
    preflight: Record<string, unknown> | null | undefined
): TrustBoundaryAnalysisApplicability {
    if (!preflight) {
        return { required: false, reasons: [] };
    }
    const reasons: string[] = [];
    const triggers = isRecord(preflight.triggers) ? preflight.triggers : {};
    for (const trigger of ['security', 'security_intent', 'protected_control_plane_changed']) {
        if (triggers[trigger] === true) {
            reasons.push(`trigger:${trigger}`);
        }
    }
    const changedFiles = Array.isArray(preflight.changed_files)
        ? preflight.changed_files.map(normalizeChangedFile).filter(Boolean)
        : [];
    for (const changedFile of changedFiles) {
        if (matchesSensitiveChangedFile(changedFile)) {
            reasons.push(`changed_file:${changedFile}`);
        }
    }
    return {
        required: reasons.length > 0,
        reasons: [...new Set(reasons)]
    };
}

export function buildTrustBoundaryMatrixScaffold(): TrustBoundaryMatrixEntry[] {
    return [{
        boundary_id: '',
        boundary: '',
        authority_source: '',
        mutable_inputs: [],
        integrity_evidence: [],
        canonical_reconstruction: '',
        toctou_replay: '',
        negative_paths: [{
            kind: 'other',
            scenario: '',
            expected_behavior: '',
            evidence_files: []
        }]
    }];
}

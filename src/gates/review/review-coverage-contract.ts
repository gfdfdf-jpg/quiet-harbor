import { stringSha256 } from '../../gate-runtime/hash';
import { redactSensitiveData } from '../../core/redaction';
import { normalizePath } from '../shared/helpers';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';

export type ReviewCoverageObligationKind = 'file' | 'boundary' | 'category' | 'validation' | 'criterion';

export interface ReviewCoverageObligation {
    id: string;
    kind: ReviewCoverageObligationKind;
    target: string;
    source?: string;
    validation_binding?: QualityValidationObligation;
    expected_finding_ids?: string[];
    task_criterion?: TaskAcceptanceCriterion;
}

export interface TaskAcceptanceCriterion { text: string; source: string; section_sha256: string; }

export interface ReviewCoverageContract {
    schema_version: 1;
    required: boolean;
    review_type: string;
    obligations: ReviewCoverageObligation[];
    obligation_count: number;
    contract_sha256: string;
}

const REVIEW_CATEGORY_IDS: Record<string, readonly string[]> = {
    code: [
        'scope-simplicity',
        'correctness-edge-cases',
        'regression-contract-compatibility',
        'static-hygiene',
        'security-input-validation',
        'test-adequacy',
        'documentation-impact'
    ],
    refactor: [
        'behavior-preservation',
        'contract-compatibility',
        'simplicity-complexity',
        'coupling-cohesion',
        'static-hygiene',
        'test-adequacy'
    ],
    test: [
        'strategy-scope',
        'positive-negative-paths',
        'regression-recovery',
        'isolation-flakiness',
        'execution-evidence'
    ],
    security: ['trust-boundaries', 'authorization', 'input-validation', 'secrets-data-exposure', 'adversarial-paths'],
    db: ['schema-contract', 'migration-safety', 'transactionality', 'query-correctness', 'rollback'],
    api: ['request-contract', 'response-contract', 'error-contract', 'compatibility', 'validation'],
    performance: ['hot-paths', 'complexity', 'allocation-io', 'concurrency', 'measurement'],
    infra: ['deployment-contract', 'configuration', 'failure-recovery', 'observability', 'rollback'],
    dependency: ['version-compatibility', 'transitive-impact', 'security-advisories', 'runtime-support', 'lockfile-integrity']
};

function normalizeChangedFiles(changedFiles: readonly string[]): string[] {
    return [...new Set(changedFiles
        .map((entry) => normalizePath(String(entry || '').trim()))
        .filter(Boolean))].sort();
}

function normalizeIdentifier(value: string): string {
    return String(value || '')
        .trim()
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toUpperCase();
}

function classifyBoundary(filePath: string): string {
    if (/(?:^|\/)tests?\//u.test(filePath) || /\.(?:test|spec)\.[^.]+$/u.test(filePath)) {
        return 'test-behavior';
    }
    if (/(?:^|\/)(?:docs?|template\/docs)\//u.test(filePath) || /(?:^|\/)(?:README|CHANGELOG)\.md$/iu.test(filePath)) {
        return 'documentation-contract';
    }
    if (/\.(?:json|ya?ml|toml|ini)$/iu.test(filePath) || /(?:^|\/)config(?:\/|$)/u.test(filePath)) {
        return 'configuration-contract';
    }
    if (/\.(?:c|m)?[jt]sx?$/iu.test(filePath)) {
        return 'runtime-behavior';
    }
    return 'integration-surface';
}

function contractPayload(options: {
    reviewType: string;
    required: boolean;
    obligations: ReviewCoverageObligation[];
}): Omit<ReviewCoverageContract, 'contract_sha256'> {
    return {
        schema_version: 1,
        required: options.required,
        review_type: options.reviewType,
        obligations: options.obligations,
        obligation_count: options.obligations.length
    };
}

export function buildReviewCoverageContract(options: {
    reviewType: string;
    changedFiles: readonly string[];
    categoryIds?: readonly string[];
    validationObligations?: readonly QualityValidationObligation[];
    acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
}): ReviewCoverageContract {
    const reviewType = String(options.reviewType || '').trim().toLowerCase();
    const changedFiles = normalizeChangedFiles(options.changedFiles);
    const fileObligations = changedFiles.map((filePath, index): ReviewCoverageObligation => ({
        id: `FILE-${String(index + 1).padStart(3, '0')}`,
        kind: 'file',
        target: filePath
    }));
    const boundaryObligations = [...new Set(changedFiles.map(classifyBoundary))]
        .sort()
        .map((boundary): ReviewCoverageObligation => ({
            id: `BOUNDARY-${normalizeIdentifier(boundary)}`,
            kind: 'boundary',
            target: boundary
        }));
    const categoryIds = [...new Set((options.categoryIds || REVIEW_CATEGORY_IDS[reviewType] || ['assigned-review-contract'])
        .map((entry) => String(entry || '').trim().toLowerCase())
        .filter(Boolean))].sort();
    const categoryObligations = (changedFiles.length > 0 ? categoryIds : []).map((category): ReviewCoverageObligation => ({
        id: `CATEGORY-${normalizeIdentifier(category)}`,
        kind: 'category',
        target: category
    }));
    const validationObligations = [...(options.validationObligations || [])]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((binding): ReviewCoverageObligation => ({
            id: `VALIDATION-${binding.id.toUpperCase()}`,
            kind: 'validation',
            target: `${binding.recipe_id}/${binding.target_id}: ${binding.selector}`,
            source: binding.source_identity.path,
            validation_binding: {
                id: binding.id, recipe_id: binding.recipe_id, target_id: binding.target_id,
                selector: binding.selector,
                source_identity: { path: binding.source_identity.path, sha256: binding.source_identity.sha256,
                    size: binding.source_identity.size, identity: binding.source_identity.identity },
                snapshot_sha256: binding.snapshot_sha256, execution: binding.execution,
                attempt_id: binding.attempt_id, result_status: binding.result_status,
                result_sha256: binding.result_sha256,
                ...(binding.case_execution ? { case_execution: { ...binding.case_execution } } : {})
            }
        }));
    const criteria = (options.acceptanceCriteria || []).map((criterion, index): ReviewCoverageObligation => ({
        id: 'ACCEPTANCE-' + String(index + 1).padStart(3, '0'), kind: 'criterion',
        target: criterion.text, source: criterion.source, task_criterion: { ...criterion }
    }));
    const obligations = [...fileObligations, ...boundaryObligations, ...categoryObligations, ...validationObligations, ...criteria];
    const payload = contractPayload({
        reviewType,
        required: changedFiles.length > 0 || validationObligations.length > 0 || criteria.length > 0,
        obligations
    });
    return {
        ...payload,
        contract_sha256: stringSha256(JSON.stringify(payload)) || ''
    };
}

export function getReviewCoverageContractViolations(
    value: unknown,
    expected: {
        reviewType: string;
        changedFiles: readonly string[];
        categoryIds?: readonly string[];
        validationObligations?: readonly QualityValidationObligation[];
        acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
    }
): string[] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return ['Review context is missing the required coverage_contract object.'];
    }
    return getPreparedReviewCoverageContractViolations(value, buildReviewCoverageContract(expected));
}

export function getPreparedReviewCoverageContractViolations(value: unknown, deterministic: ReviewCoverageContract): string[] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return ['Review context is missing the required coverage_contract object.'];
    }
    const actual = value as ReviewCoverageContract;
    const actualJson = JSON.stringify(actual);
    if (actualJson === JSON.stringify(deterministic)) {
        return [];
    }
    // Durable artifacts are written through secret redaction, so a selector such as
    // `neverFollowsTokenRedirects` is stored as <redacted> while its hash stays exact.
    const redactedDeterministic = redactSensitiveData(deterministic) as ReviewCoverageContract;
    if (actual.contract_sha256 === deterministic.contract_sha256 && actualJson === JSON.stringify(redactedDeterministic)) {
        return [];
    }
    return [
        `Review coverage contract does not match the deterministic current-scope contract for ` +
        `'${deterministic.review_type}'. Expected sha256=${deterministic.contract_sha256}; ` +
        `actual sha256=${String(actual.contract_sha256 || 'missing')}. ` +
        `First difference: ${describeFirstCoverageContractDifference(actual, deterministic, redactedDeterministic)}.`
    ];
}

function describeFirstCoverageContractDifference(
    actual: ReviewCoverageContract, expected: ReviewCoverageContract, redactedExpected: ReviewCoverageContract
): string {
    const matchesEither = (value: unknown, plain: unknown, redacted: unknown): boolean =>
        JSON.stringify(value) === JSON.stringify(plain) || JSON.stringify(value) === JSON.stringify(redacted);
    for (const field of ['schema_version', 'required', 'review_type', 'obligation_count'] as const) {
        if (!matchesEither(actual[field], expected[field], redactedExpected[field])) {
            return `${field} is ${JSON.stringify(actual[field])}, expected ${JSON.stringify(expected[field])}`;
        }
    }
    const actualObligations = Array.isArray(actual.obligations) ? actual.obligations : [];
    const count = Math.max(actualObligations.length, expected.obligations.length);
    for (let index = 0; index < count; index += 1) {
        const left = actualObligations[index];
        const right = expected.obligations[index];
        const redactedRight = redactedExpected.obligations[index];
        if (!matchesEither(left, right, redactedRight)) {
            const id = String(right?.id || left?.id || `#${index + 1}`);
            if (!left || !right) return `obligation ${id} is ${left ? 'unexpected' : 'missing'}`;
            const key = [...new Set([...Object.keys(left), ...Object.keys(right)])]
                .find(name => !matchesEither((left as unknown as Record<string, unknown>)[name],
                    (right as unknown as Record<string, unknown>)[name],
                    (redactedRight as unknown as Record<string, unknown> | undefined)?.[name]));
            return `obligation ${id} field ${key || 'order'} differs`;
        }
    }
    if (actual.contract_sha256 !== expected.contract_sha256) return 'contract_sha256 differs';
    return 'object key order or extra fields differ';
}

export function parseReviewEvidenceLocation(location: string): { filePath: string; line: number } | null {
    const match = /^(.*?)(?::(\d+)|#L(\d+))$/u.exec(String(location || '').trim());
    if (!match) {
        return null;
    }
    const line = Number(match[2] || match[3]);
    const filePath = normalizePath(match[1]);
    return filePath && Number.isSafeInteger(line) && line > 0 ? { filePath, line } : null;
}

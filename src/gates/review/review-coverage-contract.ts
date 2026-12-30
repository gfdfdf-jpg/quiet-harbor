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
        'input-validation',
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
    security: ['external-data-checks', 'authorization', 'input-validation', 'secrets-data-exposure', 'wrong-input-handling'],
    db: ['schema-contract', 'migration-safety', 'transactionality', 'query-correctness', 'rollback'],
    api: ['request-contract', 'response-contract', 'error-contract', 'compatibility', 'validation'],
    performance: ['hot-paths', 'complexity', 'allocation-io', 'concurrency', 'measurement'],
    infra: ['deployment-contract', 'configuration', 'failure-recovery', 'observability', 'rollback'],
    dependency: ['version-compatibility', 'transitive-impact', 'security-advisories', 'runtime-support', 'lockfile-integrity']
};

/** Category names of finished reviews that were recorded before the names said what the reviewer has to read. */
const EARLIER_CATEGORY_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    code: { 'input-validation': 'security-input-validation' },
    security: { 'external-data-checks': 'trust-boundaries', 'wrong-input-handling': 'adversarial-paths' }
};

const READ_INPUT_VALIDATION = 'does the changed code check the type, range, format and size of the values it receives, and what does it do with wrong ones?';

/** What to read in the changed code for each category whose name alone does not say it. Not part of the contract hash. */
const REVIEW_CATEGORY_DESCRIPTIONS: Readonly<Record<string, string>> = {
    'input-validation': READ_INPUT_VALIDATION,
    validation: READ_INPUT_VALIDATION,
    'external-data-checks': 'where does the changed code accept data or stored state that it did not create itself, and does it check them there before use?',
    authorization: 'does the changed code keep the existing permission and ownership checks before it reads, changes or deletes something?',
    'secrets-data-exposure': 'do the changed lines put passwords, keys, tokens or personal data into source, logs, error messages or output?',
    'wrong-input-handling': 'does the code check the data it receives, and what does it do when the data is missing, wrong, repeated, outdated or belongs to someone else? Do its tests show it?',
    'security-advisories': 'do the manifests and lockfiles in the change add, remove or change a package, version or source in a way that is visibly unsafe, '
        + 'such as an unpinned or replaced one? Judge from these files. Missing external advisory data is a residual risk to report, not a reason to skip the category.'
};

const CATEGORY_READING_LINE = 'Answer these categories by reading the changed code and its tests. '
    + 'When the change has no such place, cite the lines you inspected, say so in the observation and leave finding_ids empty.';

/** The explanation of the given category obligations; empty when their ids say enough. */
export function buildReviewCategoryDescriptionLines(obligationIds: readonly string[]): string[] {
    const lines = Object.entries(REVIEW_CATEGORY_DESCRIPTIONS).flatMap(([category, description]) => {
        const id = `CATEGORY-${normalizeIdentifier(category)}`;
        return obligationIds.includes(id) ? [`${id} means: ${description}`] : [];
    });
    return lines.length ? [...lines, CATEGORY_READING_LINE] : [];
}

/** The question a missing category leaves unanswered, for the correction of the report. */
export function describeMissingCategory(obligationId: string): string {
    const description = Object.entries(REVIEW_CATEGORY_DESCRIPTIONS)
        .find(([category]) => `CATEGORY-${normalizeIdentifier(category)}` === obligationId)?.[1];
    return !obligationId.startsWith('CATEGORY-') ? ''
        : ' Read the changed code and its tests and answer it with path:line evidence: '
            + (description ?? `what do they show about ${obligationId.slice('CATEGORY-'.length).replaceAll('-', ' ').toLowerCase()}?`);
}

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

/** The same contract under the category names of a review that was recorded before they were renamed. */
export function alignReviewCategoryNames(recorded: unknown, contract: ReviewCoverageContract): ReviewCoverageContract {
    const names = EARLIER_CATEGORY_NAMES[contract.review_type] || {};
    const recordedObligations = (recorded as Partial<ReviewCoverageContract> | null | undefined)?.obligations;
    if (!Array.isArray(recordedObligations)
        || !recordedObligations.some(item => item?.kind === 'category' && Object.values(names).includes(item.target))) return contract;
    const categories = contract.obligations.filter(item => item.kind === 'category')
        .map(item => names[item.target] || item.target).sort()
        .map((target): ReviewCoverageObligation => ({ id: `CATEGORY-${normalizeIdentifier(target)}`, kind: 'category', target }));
    const payload = contractPayload({
        reviewType: contract.review_type,
        required: contract.required,
        obligations: contract.obligations.map(item => item.kind === 'category' ? categories.shift() as ReviewCoverageObligation : item)
    });
    return { ...payload, contract_sha256: stringSha256(JSON.stringify(payload)) || '' };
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

export function getPreparedReviewCoverageContractViolations(value: unknown, current: ReviewCoverageContract): string[] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return ['Review context is missing the required coverage_contract object.'];
    }
    const deterministic = alignReviewCategoryNames(value, current);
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

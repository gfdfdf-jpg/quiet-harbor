import { normalizeReviewReceiptReviewerProvenance } from '../../gate-runtime/review-context';
import {
    REVIEW_EVIDENCE_AGENT_IDENTITY_PREFIX,
    REVIEW_EVIDENCE_REQUIRED_EXECUTION_MODE,
    REVIEW_EVIDENCE_REQUIRED_PROVENANCE_ATTESTATION_TYPE,
    REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL
} from './review-evidence-contract';

type ReviewerExecutionMode = 'DELEGATED_SUBAGENT';
const REQUIRED_EXECUTION_MODE_TOKEN = REVIEW_EVIDENCE_REQUIRED_EXECUTION_MODE.toUpperCase() as ReviewerExecutionMode;

export interface ReviewTrustEvidenceEntry {
    review_type: string;
    trust_level?: string | null;
    reviewer_execution_mode?: string | null;
    reviewer_identity?: string | null;
    reviewer_fallback_reason?: string | null;
    reviewer_fallback_reason_required?: boolean | null;
    reviewer_provenance?: unknown;
    reused_existing_review?: boolean | null;
}

export interface ReviewTrustSummary {
    status:
        | 'UNAVAILABLE'
        | 'ASSERTED_LOCAL_ONLY'
        | 'LEGACY_LOCAL_AUDITED_CLAIM'
        | 'MIXED_LOCAL_TRUST'
        | 'INDEPENDENT_AUDITED';
    trust_levels: string[];
    execution_modes: string[];
    independent_review_attested: boolean;
    reused_count: number;
    fresh_count: number;
    completion_policy: 'ASSERTED_LOCAL_BLOCKED' | 'INDEPENDENT_REVIEW_ATTESTED';
    visible_summary_line: string;
    policy_summary_line: string;
}

export interface ReviewTrustCompatibilityArtifact {
    content?: string | null;
    receipt?: Record<string, unknown> | null;
    reviewContext?: Record<string, unknown> | null;
}

function normalizeToken(value: unknown): string | null {
    const normalized = String(value || '').trim().toUpperCase();
    return normalized ? normalized : null;
}

type NormalizedReviewTrustLevel = 'LOCAL_ASSERTED' | 'LOCAL_AUDITED' | 'INDEPENDENT_AUDITED';

function normalizeReviewTrustLevel(value: unknown): NormalizedReviewTrustLevel | null {
    const normalized = normalizeToken(value);
    if (normalized === 'LOCAL_ASSERTED' || normalized === 'LOCAL_AUDITED' || normalized === REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL) {
        return normalized;
    }
    return null;
}

function normalizeReviewerExecutionMode(value: unknown): ReviewerExecutionMode | null {
    const normalized = normalizeToken(value);
    if (normalized === REQUIRED_EXECUTION_MODE_TOKEN) {
        return normalized;
    }
    return null;
}

function formatModes(executionModes: ReviewerExecutionMode[]): string {
    return executionModes.length > 0 ? executionModes.join(', ') : 'unknown execution mode';
}

function formatReuse(reusedCount: number, freshCount: number): string {
    if (reusedCount > 0 && freshCount > 0) {
        return ` (REUSED: ${reusedCount}, FRESH: ${freshCount})`;
    }
    if (reusedCount > 0) {
        return ' (REUSED)';
    }
    return '';
}

function formatScopeLabel(scopeCategory: string | null | undefined): string {
    const normalized = String(scopeCategory || '').trim();
    return normalized ? `${normalized} task` : 'task';
}

function getReviewTrustFallbackReasonRequired(reviewContext: Record<string, unknown> | null): boolean | null {
    if (!reviewContext) {
        return null;
    }
    const reviewerRouting = reviewContext.reviewer_routing
        && typeof reviewContext.reviewer_routing === 'object'
        && !Array.isArray(reviewContext.reviewer_routing)
        ? reviewContext.reviewer_routing as Record<string, unknown>
        : null;
    return reviewerRouting && typeof reviewerRouting.fallback_reason_required === 'boolean'
        ? reviewerRouting.fallback_reason_required
        : null;
}

function hasReviewTrustCompatibilityArtifact(artifact: ReviewTrustCompatibilityArtifact | null | undefined): boolean {
    if (!artifact || typeof artifact !== 'object') {
        return false;
    }
    if (typeof artifact.content === 'string' && artifact.content.trim()) {
        return true;
    }
    if (artifact.receipt && typeof artifact.receipt === 'object' && !Array.isArray(artifact.receipt)) {
        return true;
    }
    return !!(
        artifact.reviewContext
        && typeof artifact.reviewContext === 'object'
        && !Array.isArray(artifact.reviewContext)
    );
}

export function buildReviewTrustSummaryFromCompatibilityArtifacts(
    artifacts: Record<string, ReviewTrustCompatibilityArtifact>,
    scopeCategory: string | null | undefined
): ReviewTrustSummary | null {
    const artifactEntries = Object.entries(artifacts);
    const discoveredArtifacts = artifactEntries.filter(([, artifact]) => hasReviewTrustCompatibilityArtifact(artifact)).length;
    if (discoveredArtifacts <= 0) {
        return null;
    }

    const entries = artifactEntries.flatMap(([reviewType, artifact]) => {
        if (!artifact || typeof artifact !== 'object') {
            return [];
        }
        const receipt = artifact.receipt
            && typeof artifact.receipt === 'object'
            && !Array.isArray(artifact.receipt)
            ? artifact.receipt
            : null;
        const reviewContext = artifact.reviewContext
            && typeof artifact.reviewContext === 'object'
            && !Array.isArray(artifact.reviewContext)
            ? artifact.reviewContext
            : null;
        const artifactContent = typeof artifact.content === 'string' ? artifact.content.trim() : '';
        if (!receipt || !artifactContent) {
            return [];
        }
        return [{
            review_type: reviewType,
            trust_level: typeof receipt.trust_level === 'string' ? receipt.trust_level : null,
            reviewer_execution_mode: typeof receipt.reviewer_execution_mode === 'string'
                ? receipt.reviewer_execution_mode
                : null,
            reviewer_identity: typeof receipt.reviewer_identity === 'string' ? receipt.reviewer_identity : null,
            reviewer_fallback_reason: typeof receipt.reviewer_fallback_reason === 'string'
                ? receipt.reviewer_fallback_reason
                : null,
            reviewer_fallback_reason_required: getReviewTrustFallbackReasonRequired(reviewContext),
            reviewer_provenance: receipt.reviewer_provenance ?? null,
            reused_existing_review: receipt.reused_existing_review === true
        }];
    });

    return buildReviewTrustSummary(entries, scopeCategory, discoveredArtifacts);
}

interface UsableReviewTrustEvidence {
    trust_level: NormalizedReviewTrustLevel;
    execution_mode: ReviewerExecutionMode;
    reused: boolean;
}

function readUsableReviewTrustEvidence(entry: ReviewTrustEvidenceEntry): UsableReviewTrustEvidence | null {
    const trustLevel = normalizeReviewTrustLevel(entry.trust_level);
    const executionMode = normalizeReviewerExecutionMode(entry.reviewer_execution_mode);
    const reviewerIdentity = String(entry.reviewer_identity || '').trim();
    const fallbackReason = String(entry.reviewer_fallback_reason || '').trim();
    // The only accepted execution mode is delegated, so provenance and an agent identity are always required.
    const provenance = entry.reviewer_provenance != null
        ? normalizeReviewReceiptReviewerProvenance(entry.reviewer_provenance)
        : null;
    if (
        trustLevel == null
        || executionMode == null
        || !reviewerIdentity.startsWith(REVIEW_EVIDENCE_AGENT_IDENTITY_PREFIX)
        || fallbackReason
        || entry.reviewer_fallback_reason_required === true
        || provenance == null
    ) {
        return null;
    }
    if (
        trustLevel === 'INDEPENDENT_AUDITED'
        && provenance.attestation_type !== REVIEW_EVIDENCE_REQUIRED_PROVENANCE_ATTESTATION_TYPE
    ) {
        return null;
    }
    return { trust_level: trustLevel, execution_mode: executionMode, reused: entry.reused_existing_review === true };
}

function describeReviewTrustLevels(
    trustLevels: NormalizedReviewTrustLevel[],
    evidenceSource: string
): Pick<ReviewTrustSummary, 'status' | 'visible_summary_line'> {
    if (trustLevels.length === 1 && trustLevels[0] === REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL) {
        return {
            status: 'INDEPENDENT_AUDITED',
            visible_summary_line: `Review trust: INDEPENDENT_AUDITED${evidenceSource}; independent reviewer launch attested.`
        };
    }
    if (trustLevels.length === 1 && trustLevels[0] === 'LOCAL_ASSERTED') {
        return {
            status: 'ASSERTED_LOCAL_ONLY',
            visible_summary_line: `Review trust: LOCAL_ASSERTED${evidenceSource}; not independent audited review.`
        };
    }
    if (trustLevels.length === 1 && trustLevels[0] === 'LOCAL_AUDITED') {
        return {
            status: 'LEGACY_LOCAL_AUDITED_CLAIM',
            visible_summary_line:
                `Review trust: legacy LOCAL_AUDITED claim${evidenceSource}; ` +
                'treat as local historical evidence, not independent audited review.'
        };
    }
    return {
        status: 'MIXED_LOCAL_TRUST',
        visible_summary_line:
            `Review trust: mixed local trust receipts (${trustLevels.join(', ')})${evidenceSource}; ` +
            'not independent audited review.'
    };
}

export function buildReviewTrustSummary(
    entries: ReviewTrustEvidenceEntry[],
    scopeCategory: string | null | undefined,
    requiredReviewCount = entries.length
): ReviewTrustSummary | null {
    if (requiredReviewCount <= 0) {
        return null;
    }

    const usableEntries = entries
        .map(readUsableReviewTrustEvidence)
        .filter((entry): entry is UsableReviewTrustEvidence => entry != null);
    const trustLevels = [...new Set(usableEntries.map((entry) => entry.trust_level))].sort();
    const executionModes = [...new Set(usableEntries.map((entry) => entry.execution_mode))].sort();
    const reusedCount = usableEntries.filter((entry) => entry.reused).length;
    const freshCount = usableEntries.length - reusedCount;
    const unavailable = usableEntries.length === 0 || usableEntries.length < requiredReviewCount;
    const trust = unavailable
        ? {
            status: 'UNAVAILABLE' as const,
            visible_summary_line: 'Review trust: unavailable (required review trust evidence incomplete or invalid).'
        }
        : describeReviewTrustLevels(trustLevels, `${formatReuse(reusedCount, freshCount)} via ${formatModes(executionModes)}`);
    const independentlyAttested = trust.status === 'INDEPENDENT_AUDITED';
    const scopeLabel = formatScopeLabel(scopeCategory);
    return {
        status: trust.status,
        trust_levels: unavailable ? [] : trustLevels,
        execution_modes: executionModes,
        independent_review_attested: independentlyAttested,
        reused_count: reusedCount,
        fresh_count: freshCount,
        completion_policy: independentlyAttested ? 'INDEPENDENT_REVIEW_ATTESTED' : 'ASSERTED_LOCAL_BLOCKED',
        visible_summary_line: trust.visible_summary_line,
        policy_summary_line: independentlyAttested
            ? `Review policy: independent reviewer launch attestation satisfies mandatory review for this ${scopeLabel}.`
            : `Review policy: asserted local review cannot satisfy mandatory independent review for this ${scopeLabel}; ` +
                'use independent reviewer launch attestation or human sign-off.'
    };
}

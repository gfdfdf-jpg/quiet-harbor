import type { ReviewerRemediationCoverageDeclaration } from '../review-remediation/review-remediation-review-contract';
import { nativeCaseResolutionJsonSchema, type NativeCaseResolution } from './native-case-semantics';

export const REVIEW_FINDINGS_SCHEMA_VERSION = 2 as const;

export const REVIEW_FINDINGS_ID_PATTERN = /^F-\d{3}$/u;
export const REVIEW_RESIDUAL_RISK_ID_PATTERN = /^R-\d{3}$/u;
export const REVIEW_VALIDATION_NOTE_ID_PATTERN = /^N-\d{3}$/u;

export type ReviewFindingsSeverity = 'critical' | 'high' | 'medium' | 'low';
export type ReviewFocusedCommandOutcome = 'passed' | 'failed' | 'unavailable' | 'prohibited';

export interface ReviewFindingsEvidence {
    location: string;
    observation: string;
}

export interface ReviewFindingsValidationNote {
    id: string;
    topic: string;
    note: string;
    evidence: ReviewFindingsEvidence[];
    command?: string;
    command_outcome?: ReviewFocusedCommandOutcome;
    diagnostics?: string;
    finding_ids?: string[];
}

export interface ReviewFindingsCoverageLedgerEntry {
    obligation_id: string;
    evidence: ReviewFindingsEvidence[];
    finding_ids: string[];
    case_resolution?: NativeCaseResolution;
}

export interface ReviewFindingsCoverageLedger {
    coverage_contract_sha256: string;
    entries: ReviewFindingsCoverageLedgerEntry[];
}

export interface ReviewFinding {
    id: string;
    minimum_fix_profile?: 'free' | 'fast' | 'balanced';
    title: string;
    description: string;
    evidence: ReviewFindingsEvidence[];
    coverage_obligation_ids: string[];
}

export interface ReviewFindingsBySeverity {
    critical: ReviewFinding[];
    high: ReviewFinding[];
    medium: ReviewFinding[];
    low: ReviewFinding[];
}

export interface ReviewResidualRisk {
    minimum_fix_profile?: ReviewFinding['minimum_fix_profile'];
    id: string;
    description: string;
    evidence: ReviewFindingsEvidence[];
}

export interface ReviewFindingsReport {
    /** Runtime validation enforces REVIEW_FINDINGS_SCHEMA_VERSION. */
    schema_version: number;
    task_id: string;
    review_type: string;
    review_context_sha256: string;
    tree_state_sha256: string;
    validation_notes: ReviewFindingsValidationNote[];
    coverage_ledger: ReviewFindingsCoverageLedger;
    /** Legacy construction input; runtime validation requires this field. */
    review_execution?: ReviewerRemediationCoverageDeclaration;
    findings: ReviewFindingsBySeverity;
    residual_risks: ReviewResidualRisk[];
    reviewer_notes: string[];
    resolved_related_findings?: { source: string; location: string }[];
}

export const reviewFindingsReportJsonSchema = {
    $id: 'garda-agent-orchestrator/review-findings-report.schema.json',
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    required: [
        'schema_version',
        'task_id',
        'review_type',
        'review_context_sha256',
        'tree_state_sha256',
        'validation_notes',
        'coverage_ledger',
        'review_execution',
        'findings',
        'residual_risks',
        'reviewer_notes'
    ],
    properties: {
        schema_version: { const: REVIEW_FINDINGS_SCHEMA_VERSION },
        task_id: { type: 'string', minLength: 1 },
        review_type: { type: 'string', minLength: 1 },
        review_context_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        tree_state_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        validation_notes: {
            type: 'array',
            minItems: 1,
            items: { $ref: '#/definitions/validation_note' }
        },
        coverage_ledger: { $ref: '#/definitions/coverage_ledger' },
        review_execution: { $ref: '#/definitions/review_execution' },
        findings: { $ref: '#/definitions/findings_by_severity' },
        residual_risks: {
            type: 'array',
            items: { $ref: '#/definitions/residual_risk' }
        },
        reviewer_notes: { type: 'array', items: { type: 'string' } },
        resolved_related_findings: {
            type: 'array',
            items: {
                type: 'object', additionalProperties: false, required: ['source', 'location'],
                properties: {
                    source: { type: 'string', pattern: '^[a-z][a-z0-9_-]*:F-[0-9]{3}:[a-f0-9]{64}$' },
                    location: { type: 'string', minLength: 1 }
                }
            }
        }
    } satisfies Record<keyof ReviewFindingsReport, unknown>,
    definitions: {
        evidence: {
            type: 'object',
            additionalProperties: false,
            required: ['location', 'observation'],
            properties: {
                location: { type: 'string', minLength: 1 },
                observation: { type: 'string', minLength: 1 }
            } satisfies Record<keyof ReviewFindingsEvidence, unknown>
        },
        validation_note: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'topic', 'note', 'evidence'],
            properties: {
                id: { type: 'string', pattern: '^N-\\d{3}$' },
                topic: { type: 'string', minLength: 1 },
                note: { type: 'string', minLength: 1 },
                evidence: {
                    type: 'array',
                    minItems: 0,
                    items: { $ref: '#/definitions/evidence' }
                },
                command: { type: 'string', minLength: 1 },
                command_outcome: { enum: ['passed', 'failed', 'unavailable', 'prohibited'] },
                diagnostics: { type: 'string', minLength: 1 },
                finding_ids: {
                    type: 'array',
                    items: { type: 'string', pattern: '^F-\\d{3}$' },
                    uniqueItems: true
                }
            } satisfies Record<keyof ReviewFindingsValidationNote, unknown>
        },
        coverage_ledger: {
            type: 'object',
            additionalProperties: false,
            required: ['coverage_contract_sha256', 'entries'],
            properties: {
                coverage_contract_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
                entries: {
                    type: 'array',
                    items: { $ref: '#/definitions/coverage_entry' }
                }
            } satisfies Record<keyof ReviewFindingsCoverageLedger, unknown>
        },
        coverage_entry: {
            type: 'object',
            additionalProperties: false,
            required: ['obligation_id', 'evidence', 'finding_ids'],
            properties: {
                obligation_id: { type: 'string', minLength: 1 },
                evidence: {
                    type: 'array',
                    minItems: 1,
                    items: { $ref: '#/definitions/evidence' }
                },
                finding_ids: {
                    type: 'array',
                    items: { type: 'string', pattern: '^F-\\d{3}$' }
                },
                case_resolution: { $ref: '#/definitions/case_resolution' }
            } satisfies Record<keyof ReviewFindingsCoverageLedgerEntry, unknown>
        },
        // Read at use time: native-case-semantics may still be loading (import cycle) when this object is built.
        get case_resolution() { return nativeCaseResolutionJsonSchema; },
        review_execution: {
            type: 'object',
            additionalProperties: false,
            required: [
                'mode',
                'contract_sha256',
                'covered_delta_targets',
                'inspected_prior_finding_ids'
            ],
            properties: {
                mode: { enum: ['FULL', 'DELTA'] },
                contract_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
                covered_delta_targets: {
                    type: 'array',
                    items: { type: 'string', minLength: 1 },
                    uniqueItems: true
                },
                inspected_prior_finding_ids: {
                    type: 'array',
                    items: { type: 'string', pattern: '^F-\\d{3}$' },
                    uniqueItems: true
                }
            } satisfies Record<keyof ReviewerRemediationCoverageDeclaration, unknown>
        },
        findings_by_severity: {
            type: 'object',
            additionalProperties: false,
            required: ['critical', 'high', 'medium', 'low'],
            properties: {
                critical: {
                    type: 'array',
                    items: { $ref: '#/definitions/finding' }
                },
                high: {
                    type: 'array',
                    items: { $ref: '#/definitions/finding' }
                },
                medium: {
                    type: 'array',
                    items: { $ref: '#/definitions/finding' }
                },
                low: {
                    type: 'array',
                    items: { $ref: '#/definitions/finding' }
                }
            } satisfies Record<keyof ReviewFindingsBySeverity, unknown>
        },
        finding: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title', 'description', 'evidence', 'coverage_obligation_ids'],
            properties: {
                id: { type: 'string', pattern: '^F-\\d{3}$' },
                minimum_fix_profile: { type: 'string', enum: ['free', 'fast', 'balanced'] },
                title: { type: 'string', minLength: 1 },
                description: { type: 'string', minLength: 1 },
                evidence: {
                    type: 'array',
                    minItems: 1,
                    items: { $ref: '#/definitions/evidence' }
                },
                coverage_obligation_ids: {
                    type: 'array',
                    minItems: 1,
                    items: { type: 'string', minLength: 1 }
                }
            } satisfies Record<keyof ReviewFinding, unknown>
        },
        residual_risk: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'description', 'evidence'],
            properties: {
                minimum_fix_profile: { type: 'string', enum: ['free', 'fast', 'balanced'] },
                id: { type: 'string', pattern: '^R-\\d{3}$' },
                description: { type: 'string', minLength: 1 },
                evidence: {
                    type: 'array',
                    minItems: 1,
                    items: { $ref: '#/definitions/evidence' }
                }
            } satisfies Record<keyof ReviewResidualRisk, unknown>
        }
    }
} as const;

export function getAllFindings(findings: ReviewFindingsBySeverity | null): ReviewFinding[] {
    if (!findings) {
        return [];
    }
    return [...findings.critical, ...findings.high, ...findings.medium, ...findings.low];
}

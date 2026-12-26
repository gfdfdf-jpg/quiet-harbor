import * as path from 'node:path';
import { stringSha256 } from '../../gate-runtime/hash';
import { writeArtifactFileAtomically } from '../../gate-runtime/review-artifacts';
import { isPathRealpathInsideRoot, normalizePath } from '../shared/helpers';
import {
    buildReviewerInstructionArtifacts,
    type ReviewerInstructionArtifacts,
    type ReviewerInstructionArtifactsOptions
} from './review-context-instruction-artifacts';
import {
    resolveExternalizedManifestValuesDirectory,
    type ExternalizedManifestValueFile
} from './review-evidence-manifest-externalization';

export {
    buildExhaustiveReviewContractLines,
    buildReviewerInstructionArtifacts,
    buildReviewerOutputContractMarkdown,
    REVIEWER_PROMPT_INSTRUCTION_REFERENCE_LINE,
    type ReviewerInstructionArtifacts,
    type ReviewerInstructionArtifactsOptions
} from './review-context-instruction-artifacts';
export {
    buildReviewEvidenceManifest,
    type ElidedReviewContextCopyReference,
    type ReviewContextElisionSource
} from './review-evidence-manifest';

export interface ReviewSkillReferenceBinding {
    schema_version: 1;
    metadata_path: string;
    metadata_sha256: string;
    reference_root_path: string;
    limits: { max_files: number; max_file_bytes: number; max_total_bytes: number; max_metadata_bytes: number };
    required_references: Array<{ reference_path: string; reference_sha256: string; reference_bytes: number }>;
}

export interface ReviewSkillBinding {
    skill_id: string;
    skill_path: string;
    skill_sha256: string | null;
    skill_directory_path: string;
    skill_entrypoint_exists: boolean;
    candidate_skill_ids: string[];
    reference_binding?: ReviewSkillReferenceBinding;
    content_scan?: {
        schema_version: 1;
        content_sha256: string;
        high_finding_ids: string[];
        risk_accepted: boolean;
        inputs: Array<{ relative_path: string; sha256: string; bytes: number }>;
    };
}

export interface ReviewContextHandoffArtifactPaths {
    ruleContextArtifactPath: string;
    rolePromptArtifactPath: string;
    promptTemplateArtifactPath: string;
    outputTemplateArtifactPath: string;
    evidenceManifestArtifactPath: string;
}

interface RuleContextSectionsSummary {
    source_file_count: number;
    summary: unknown;
    source_files: unknown;
}

export interface ReviewContextRuleContextArtifact extends Record<string, unknown> {
    artifact_path: string;
    artifact_sha256: string;
    source_file_count: number;
    strip_examples_applied: boolean;
    strip_code_blocks_applied: boolean;
    summary: unknown;
    source_files: unknown;
    preferred_prompt_artifact: string;
    role_prompt_artifact: string;
    role_prompt_sha256: string;
    preferred_role_prompt_artifact: string;
    prompt_template_artifact: string;
    prompt_template_sha256: string;
    preferred_prompt_template_artifact: string;
    output_template_artifact: string;
    output_template_sha256: string;
    instruction_contract_sha256: string;
    instruction_contract_modes: Array<'FULL' | 'DELTA'>;
    preferred_output_template_artifact: string;
    evidence_manifest_artifact: string;
    evidence_manifest_sha256: string | null;
    preferred_evidence_manifest_artifact: string;
    selected_skill: ReviewSkillBinding;
}

export interface ReviewContextReviewerHandoff extends Record<string, unknown> {
    role_prompt: {
        artifact_path: string;
        artifact_sha256: string;
        selected_skill: ReviewSkillBinding;
    };
    prompt_template: {
        artifact_path: string;
        artifact_sha256: string;
    };
    output_template: {
        artifact_path: string;
        artifact_sha256: string;
    };
}

export function resolveReviewHandoffArtifactPath(outputPath: string, suffix: string): string {
    if (outputPath.endsWith('-review-context.json')) {
        return outputPath.slice(0, -'-review-context.json'.length) + suffix;
    }
    return outputPath.replace(/\.json$/u, suffix);
}

export function buildReviewContextHandoffArtifactPaths(outputPath: string): ReviewContextHandoffArtifactPaths {
    return {
        ruleContextArtifactPath: outputPath.replace(/\.json$/, '.md'),
        rolePromptArtifactPath: resolveReviewHandoffArtifactPath(outputPath, '-role-prompt.md'),
        promptTemplateArtifactPath: resolveReviewHandoffArtifactPath(outputPath, '-prompt-template.md'),
        outputTemplateArtifactPath: resolveReviewHandoffArtifactPath(outputPath, '-output-template.md'),
        evidenceManifestArtifactPath: resolveReviewHandoffArtifactPath(outputPath, '-evidence-manifest.json')
    };
}

export function buildReviewContextHandoffArtifacts(options: ReviewerInstructionArtifactsOptions & {
    ruleContextSections: RuleContextSectionsSummary;
    promptArtifactText: string;
    stripExamplesApplied: boolean;
    stripCodeBlocksApplied: boolean;
    /** Precomputed from the same options when the reviewer prompt already binds their sha256 values. */
    instructionArtifacts?: ReviewerInstructionArtifacts;
}): {
    promptArtifactText: string;
    rolePromptArtifactText: string;
    promptTemplateArtifactText: string;
    outputTemplateArtifactText: string;
    promptArtifactSha256: string;
    rolePromptArtifactSha256: string;
    promptTemplateArtifactSha256: string;
    outputTemplateArtifactSha256: string;
    ruleContextArtifact: ReviewContextRuleContextArtifact;
    reviewerHandoff: ReviewContextReviewerHandoff;
} {
    const {
        rolePromptArtifactText,
        promptTemplateArtifactText,
        outputTemplateArtifactText,
        rolePromptArtifactSha256,
        promptTemplateArtifactSha256,
        outputTemplateArtifactSha256,
        instructionContractSha256,
        instructionContractModes
    } = options.instructionArtifacts ?? buildReviewerInstructionArtifacts(options);
    const promptArtifactSha256 = stringSha256(options.promptArtifactText) || '';

    const ruleContextArtifact: ReviewContextRuleContextArtifact = {
        artifact_path: normalizePath(options.paths.ruleContextArtifactPath),
        artifact_sha256: promptArtifactSha256,
        source_file_count: options.ruleContextSections.source_file_count,
        strip_examples_applied: options.stripExamplesApplied,
        strip_code_blocks_applied: options.stripCodeBlocksApplied,
        summary: options.ruleContextSections.summary,
        source_files: options.ruleContextSections.source_files,
        preferred_prompt_artifact: normalizePath(options.paths.ruleContextArtifactPath),
        role_prompt_artifact: normalizePath(options.paths.rolePromptArtifactPath),
        role_prompt_sha256: rolePromptArtifactSha256,
        preferred_role_prompt_artifact: normalizePath(options.paths.rolePromptArtifactPath),
        prompt_template_artifact: normalizePath(options.paths.promptTemplateArtifactPath),
        prompt_template_sha256: promptTemplateArtifactSha256,
        preferred_prompt_template_artifact: normalizePath(options.paths.promptTemplateArtifactPath),
        output_template_artifact: normalizePath(options.paths.outputTemplateArtifactPath),
        output_template_sha256: outputTemplateArtifactSha256,
        instruction_contract_sha256: instructionContractSha256,
        instruction_contract_modes: instructionContractModes,
        preferred_output_template_artifact: normalizePath(options.paths.outputTemplateArtifactPath),
        evidence_manifest_artifact: normalizePath(options.paths.evidenceManifestArtifactPath),
        evidence_manifest_sha256: null as string | null,
        preferred_evidence_manifest_artifact: normalizePath(options.paths.evidenceManifestArtifactPath),
        selected_skill: options.selectedSkill
    };

    const reviewerHandoff: ReviewContextReviewerHandoff = {
        role_prompt: {
            artifact_path: normalizePath(options.paths.rolePromptArtifactPath),
            artifact_sha256: rolePromptArtifactSha256,
            selected_skill: options.selectedSkill
        },
        prompt_template: {
            artifact_path: normalizePath(options.paths.promptTemplateArtifactPath),
            artifact_sha256: promptTemplateArtifactSha256
        },
        output_template: {
            artifact_path: normalizePath(options.paths.outputTemplateArtifactPath),
            artifact_sha256: outputTemplateArtifactSha256
        }
    };

    return {
        promptArtifactText: options.promptArtifactText,
        rolePromptArtifactText,
        promptTemplateArtifactText,
        outputTemplateArtifactText,
        promptArtifactSha256,
        rolePromptArtifactSha256,
        promptTemplateArtifactSha256,
        outputTemplateArtifactSha256,
        ruleContextArtifact,
        reviewerHandoff
    };
}

export function writeReviewContextArtifactFiles(options: {
    paths: ReviewContextHandoffArtifactPaths;
    promptArtifactText: string;
    rolePromptArtifactText: string;
    promptTemplateArtifactText: string;
    outputTemplateArtifactText: string;
    evidenceManifestText: string;
    externalizedValueFiles?: readonly ExternalizedManifestValueFile[];
    outputPath: string;
    reviewContextPayload: Record<string, unknown>;
    /** Required when sidecars are written: each one must resolve inside it, like the manifest itself. */
    repoRoot?: string;
}): void {
    const sidecars = options.externalizedValueFiles ?? [];
    if (sidecars.length > 0) {
        const valuesDirectory = resolveExternalizedManifestValuesDirectory(options.paths.evidenceManifestArtifactPath);
        for (const file of sidecars) {
            // A junction or symlink on the sidecar directory must not redirect a write outside the repository.
            if (!options.repoRoot || path.resolve(path.dirname(file.path)) !== path.resolve(valuesDirectory)
                || !isPathRealpathInsideRoot(file.path, options.repoRoot, { allowMissing: true })) {
                throw new Error('ExternalizedManifestValuePath must resolve inside repo root without symlink or junction '
                    + `escape: ${normalizePath(file.path)}.`);
            }
        }
    }
    // Content-addressed sidecars are written before the manifest that references them.
    for (const file of sidecars) writeArtifactFileAtomically(file.path, file.text);
    writeArtifactFileAtomically(options.paths.ruleContextArtifactPath, options.promptArtifactText);
    writeArtifactFileAtomically(options.paths.rolePromptArtifactPath, options.rolePromptArtifactText);
    writeArtifactFileAtomically(options.paths.promptTemplateArtifactPath, options.promptTemplateArtifactText);
    writeArtifactFileAtomically(options.paths.outputTemplateArtifactPath, options.outputTemplateArtifactText);
    writeArtifactFileAtomically(options.paths.evidenceManifestArtifactPath, options.evidenceManifestText);
    writeArtifactFileAtomically(options.outputPath, JSON.stringify(options.reviewContextPayload, null, 2) + '\n');
}

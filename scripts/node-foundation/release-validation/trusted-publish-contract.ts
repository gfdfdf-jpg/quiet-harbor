import * as path from 'node:path';

import { summarizeContractChecks, type ReleaseContractResult } from './contract-checks';
import { readTextFileIfExists } from './shared';
import {
    blockHasNonCommentLine,
    getWorkflowJobBlockUnderJobs,
    getWorkflowNamedStepBlock,
    getWorkflowUseStepBlock,
    getYamlDirectChildBlock,
    getYamlKeyBlock,
    workflowBlockContractSha256,
    workflowHasUseStep,
    workflowSourceContractSha256,
    workflowStructuralBlockContractSha256,
    yamlBlockHasScalarValue
} from './workflow-blocks';
import {
    extractWorkflowRunScripts,
    workflowJobHasExactRunLine,
    workflowJobHasRunStep,
    workflowRunScriptsIncludeAll,
    workflowRunScriptsIncludeExecutableMarkers,
    workflowRunScriptsIncludeExecutableMarkersInOrder
} from './workflow-run-scripts';
import { hasReviewedManualSelector, readWorkflowForReadiness } from './workflow-source';

const TRUSTED_RELEASE_CANDIDATE_PUBLISH_STEPS_SHA256 = '0f02ae32e899643801066a566ae552dd7ebf55537acfcc9cb7f856ae4c893d6a';
const TRUSTED_RELEASE_CI_PROOF_STEP_SHA256 = '6c179f18032c2487f7697a8cec81441bad618868deebf882f53f93fcd79d1c45';
const TRUSTED_RELEASE_CANDIDATE_PACK_STEP_SHA256 = '71b6cc1a398455b0df7347d6e4f50f786da3574b385159db4c5195290a4b1eb6';
const TRUSTED_RELEASE_PUBLISH_JOB_SHA256 = 'f56e5bb50dd0bf1ee2e3ad729623248e82f7ee228daa60d11b340d27910bf538';
// Bind all release jobs, workflow permissions, and immutable action pins.
const TRUSTED_RELEASE_WORKFLOW_SHA256 = '0ce973949eb5852009efc6b22379fa0bdae5a4c8dba3dec16ce05bba0ec1aeb6';

const TAG_VERSION_GUARD_MARKERS = [
    'set -euo pipefail',
    'GITHUB_REF_TYPE',
    'GITHUB_REF_NAME',
    'TAG_VERSION="${GITHUB_REF_NAME#v}"',
    `PACKAGE_VERSION="$(node -p "require('./package.json').version")"`,
    `LOCK_VERSION="$(node -p "require('./package-lock.json').version")"`,
    `LOCK_ROOT_VERSION="$(node -p "require('./package-lock.json').packages[''].version")"`,
    `VERSION_FILE="$(node -e "process.stdout.write(require('node:fs').readFileSync('VERSION', 'utf8').trim())")"`,
    '${TAG_VERSION}" != "${PACKAGE_VERSION}',
    '${TAG_VERSION}" != "${LOCK_VERSION}',
    '${TAG_VERSION}" != "${LOCK_ROOT_VERSION}',
    '${TAG_VERSION}" != "${VERSION_FILE}',
    'exit 1'
];

const PUBLISH_SANITY_GUARD_MARKERS = [
    'set -euo pipefail',
    'GITHUB_REF_TYPE',
    'GITHUB_REF_NAME',
    'TAG_VERSION="${GITHUB_REF_NAME#v}"',
    `PACKAGE_NAME="$(node -p "require('./package.json').name")"`,
    `PACKAGE_VERSION="$(node -p "require('./package.json').version")"`,
    `LOCK_VERSION="$(node -p "require('./package-lock.json').version")"`,
    `LOCK_ROOT_VERSION="$(node -p "require('./package-lock.json').packages[''].version")"`,
    `VERSION_FILE="$(node -e "process.stdout.write(require('node:fs').readFileSync('VERSION', 'utf8').trim())")"`,
    '${PACKAGE_NAME}" != "garda-agent-orchestrator"',
    '${TAG_VERSION}" != "${PACKAGE_VERSION}',
    '${TAG_VERSION}" != "${LOCK_VERSION}',
    '${TAG_VERSION}" != "${LOCK_ROOT_VERSION}',
    '${TAG_VERSION}" != "${VERSION_FILE}',
    'NPM_VERSION="$(npm --version)"',
    'test "${NPM_VERSION}" = "11.15.0"'
];

const CANDIDATE_PUBLISH_STEP_NAMES = [
    'Download validated release candidate',
    'Verify downloaded candidate',
    'Stage the validated tarball with npm Trusted Publishing'
];

interface ReleaseJob {
    block: string | null;
    checkoutWith: string | null;
    setupNode: string | null;
    setupWith: string | null;
    runScripts: string[];
}

function readReleaseJob(publishWorkflow: string, jobId: string): ReleaseJob {
    const block = getWorkflowJobBlockUnderJobs(publishWorkflow, jobId);
    const setupNode = getWorkflowUseStepBlock(block || '', 'actions/setup-node@v6');
    return {
        block,
        checkoutWith: getYamlKeyBlock(getWorkflowUseStepBlock(block || '', 'actions/checkout@v7.0.0'), 'with'),
        setupNode,
        setupWith: getYamlKeyBlock(setupNode, 'with'),
        runScripts: block === null ? [] : extractWorkflowRunScripts(block)
    };
}

function acceptsOnlyManualDispatch(publishWorkflow: string): boolean {
    const onBlock = getYamlKeyBlock(publishWorkflow, 'on');
    return getYamlDirectChildBlock(onBlock, 'workflow_dispatch') !== null
        && ['push', 'pull_request', 'schedule', 'workflow_call', 'release']
            .every(key => getYamlDirectChildBlock(onBlock, key) === null);
}

function bindsManualSelection(
    repoRoot: string,
    authorizeJob: string | null,
    validateJob: string | null,
    publishJob: string | null
): boolean {
    return workflowJobHasExactRunLine(authorizeJob, 'node scripts/manual-workflow-authorization.cjs')
        && blockHasNonCommentLine(authorizeJob, 'runs-on: ubuntu-latest')
        && blockHasNonCommentLine(authorizeJob, 'MANUAL_WORKFLOW: publish')
        && blockHasNonCommentLine(validateJob, 'needs: [authorize]')
        && blockHasNonCommentLine(publishJob, 'needs: [authorize, validate]')
        && hasReviewedManualSelector(repoRoot);
}

function dropsEphemeralTagRef(job: ReleaseJob): boolean {
    return workflowRunScriptsIncludeAll(job.runScripts, [
        'git update-ref -d "refs/tags/${GITHUB_REF_NAME}"'
    ]);
}

function pinsReleaseNpm(job: ReleaseJob): boolean {
    return workflowJobHasRunStep(job.block, 'npm install -g npm@11.15.0')
        && workflowRunScriptsIncludeExecutableMarkers(job.runScripts, ['test "$(npm --version)" = "11.15.0"']);
}

function requiresReleaseCommitCi(validateJob: ReleaseJob): boolean {
    const ciProofStep = getWorkflowNamedStepBlock(validateJob.block || '', 'Require successful CI for this release commit');
    return workflowStructuralBlockContractSha256(ciProofStep) === TRUSTED_RELEASE_CI_PROOF_STEP_SHA256
        && workflowRunScriptsIncludeExecutableMarkers(validateJob.runScripts, [
            'test "$(git rev-parse HEAD)" = "${GITHUB_SHA}"',
            'actions/workflows/ci.yml/runs',
            'release-candidate.cjs verify-ci'
        ]);
}

function packsAndUploadsCandidate(validateJob: ReleaseJob): boolean {
    const { block, runScripts } = validateJob;
    const packStep = getWorkflowNamedStepBlock(block || '', 'Pack and attest release candidate');
    const uploadWith = getYamlKeyBlock(getWorkflowUseStepBlock(block || '', 'actions/upload-artifact@v7.0.1'), 'with');
    return workflowStructuralBlockContractSha256(packStep) === TRUSTED_RELEASE_CANDIDATE_PACK_STEP_SHA256
        && workflowRunScriptsIncludeExecutableMarkersInOrder(runScripts, [
            'set -euo pipefail',
            'CANDIDATE_DIR="${RUNNER_TEMP}/release-candidate"',
            'npm pack --json --pack-destination "${CANDIDATE_DIR}"',
            'release-candidate.cjs create',
            'GARDA_RELEASE_CANDIDATE_PATH="${CANDIDATE_DIR}/${TARBALL_NAME}" npm run test:packaging',
            'release-candidate.cjs verify',
            'release-security-evidence.cjs attest'
        ])
        && workflowRunScriptsIncludeExecutableMarkers(runScripts, ['${GITHUB_OUTPUT}'])
        && blockHasNonCommentLine(uploadWith, 'name: release-candidate-${{ github.sha }}')
        && blockHasNonCommentLine(uploadWith, 'path: ${{ runner.temp }}/release-candidate/')
        && blockHasNonCommentLine(uploadWith, 'if-no-files-found: error')
        && blockHasNonCommentLine(block, 'tarball_sha256: ${{ steps.pack.outputs.tarball_sha256 }}')
        && blockHasNonCommentLine(block, 'tarball_name: ${{ steps.pack.outputs.tarball_name }}');
}

/** The candidate steps must follow each other directly and end the publish job. */
function endsWithAdjacentSteps(publishJob: string, steps: readonly string[]): boolean {
    const positions = steps.map((step) => publishJob.indexOf(step));
    return positions.every((position) => position >= 0)
        && positions.every((position, index) =>
            publishJob.slice(position + steps[index].length, positions[index + 1]).trim() === '');
}

function publishesValidatedCandidate(publishJob: ReleaseJob, publishPermissions: string | null): boolean {
    const { block, runScripts } = publishJob;
    const candidateSteps = CANDIDATE_PUBLISH_STEP_NAMES
        .map((name) => getWorkflowNamedStepBlock(block || '', name))
        .filter((step): step is string => step !== null);
    return blockHasNonCommentLine(publishPermissions, 'actions: read')
        && candidateSteps.length === CANDIDATE_PUBLISH_STEP_NAMES.length
        && endsWithAdjacentSteps(block || '', candidateSteps)
        && workflowBlockContractSha256(candidateSteps.join('\n')) === TRUSTED_RELEASE_CANDIDATE_PUBLISH_STEPS_SHA256
        && workflowStructuralBlockContractSha256(block) === TRUSTED_RELEASE_PUBLISH_JOB_SHA256
        && workflowRunScriptsIncludeExecutableMarkers(runScripts, ['release-security-evidence.cjs verify'])
        && !workflowJobHasRunStep(block, 'npm run release:preflight');
}

/** Checkout, Node setup and runner requirements that both release jobs share. */
function hasReleaseJobSetup({ block, setupNode, setupWith }: ReleaseJob): boolean {
    return block !== null
        && blockHasNonCommentLine(block, 'runs-on: ubuntu-latest')
        && workflowHasUseStep(block, 'actions/checkout@v7.0.0')
        && setupNode !== null
        && blockHasNonCommentLine(setupWith, "node-version: ${{ env.NODE_VERSION }}")
        && blockHasNonCommentLine(setupWith, 'package-manager-cache: false');
}

function runsReleaseValidation({ block }: ReleaseJob): boolean {
    return workflowJobHasRunStep(block, 'npm ci --no-fund --no-audit')
        && workflowJobHasRunStep(block, 'npm run validate:release-readiness')
        && workflowJobHasRunStep(block, 'npm run test:release-smoke')
        && workflowJobHasRunStep(block, 'npm run validate:package-surface')
        && getWorkflowUseStepBlock(block || '', 'actions/upload-artifact@v7.0.1') !== null;
}

function stagesThroughNpmEnvironment({ block, setupWith }: ReleaseJob, publishPermissions: string | null): boolean {
    return blockHasNonCommentLine(block, 'needs: [authorize, validate]')
        && blockHasNonCommentLine(block, 'environment: npm-release')
        && blockHasNonCommentLine(publishPermissions, 'contents: read')
        && blockHasNonCommentLine(publishPermissions, 'id-token: write')
        && blockHasNonCommentLine(setupWith, 'registry-url: https://registry.npmjs.org')
        && !workflowJobHasExactRunLine(block, 'npm publish');
}

export function validateTrustedPublishWorkflowContract(repoRoot: string): ReleaseContractResult {
    const publishSourceWorkflow = readWorkflowForReadiness(repoRoot, 'publish.yml', true);
    const publishWorkflow = readWorkflowForReadiness(repoRoot, 'publish.yml');
    const publishWorkflowExactlyReviewed = workflowSourceContractSha256(publishSourceWorkflow)
        === TRUSTED_RELEASE_WORKFLOW_SHA256;
    const authorizeJob = getWorkflowJobBlockUnderJobs(publishWorkflow, 'authorize');
    const validateJob = readReleaseJob(publishWorkflow, 'validate');
    const publishJob = readReleaseJob(publishWorkflow, 'publish');
    const publishPermissions = getYamlKeyBlock(publishJob.block, 'permissions');

    const manualDrivenOnly = acceptsOnlyManualDispatch(publishWorkflow);
    const manualSelectionBound = bindsManualSelection(repoRoot, authorizeJob, validateJob.block, publishJob.block);
    const nodeVersionPinned = yamlBlockHasScalarValue(getYamlKeyBlock(publishWorkflow, 'env'), 'NODE_VERSION', ['24', '24.x']);
    const actionsHistoryReadable = blockHasNonCommentLine(getYamlKeyBlock(publishWorkflow, 'permissions'), 'actions: read');
    const fullTagHistoryAvailable = blockHasNonCommentLine(validateJob.checkoutWith, 'fetch-depth: 0')
        && blockHasNonCommentLine(publishJob.checkoutWith, 'fetch-depth: 0');
    const tagVersionGuard = workflowRunScriptsIncludeAll(validateJob.runScripts, TAG_VERSION_GUARD_MARKERS);
    const publishSanityGuard = workflowRunScriptsIncludeAll(publishJob.runScripts, PUBLISH_SANITY_GUARD_MARKERS);
    const validateDropsEphemeralTagRef = dropsEphemeralTagRef(validateJob);
    const publishDropsEphemeralTagRef = dropsEphemeralTagRef(publishJob);
    const ciCommitBound = requiresReleaseCommitCi(validateJob);
    const releaseNpmPinned = pinsReleaseNpm(validateJob) && pinsReleaseNpm(publishJob);
    const candidatePackAndUpload = packsAndUploadsCandidate(validateJob);
    const publishUsesValidatedCandidate = publishesValidatedCandidate(publishJob, publishPermissions);

    const sharedJobContract = fullTagHistoryAvailable && nodeVersionPinned && manualSelectionBound && releaseNpmPinned;
    const validateJobContract = sharedJobContract
        && hasReleaseJobSetup(validateJob)
        && runsReleaseValidation(validateJob)
        && actionsHistoryReadable
        && tagVersionGuard
        && validateDropsEphemeralTagRef
        && ciCommitBound
        && candidatePackAndUpload;
    const publishJobContract = sharedJobContract
        && hasReleaseJobSetup(publishJob)
        && stagesThroughNpmEnvironment(publishJob, publishPermissions)
        && publishSanityGuard
        && publishDropsEphemeralTagRef
        && publishUsesValidatedCandidate;
    const tokenlessOidc = !publishWorkflow.includes('NODE_AUTH_TOKEN')
        && !publishWorkflow.includes('NPM_TOKEN')
        && !publishWorkflow.includes('--provenance')
        && !publishWorkflow.includes('self-hosted');

    return summarizeContractChecks([
        { passed: publishWorkflow !== '', detail: 'publish.yml present' },
        { passed: publishWorkflowExactlyReviewed, detail: 'publish workflow exactly matches the reviewed release path' },
        { passed: manualDrivenOnly, detail: 'publish.yml accepts only manual dispatch' },
        { passed: manualSelectionBound, detail: 'publish jobs require exact-SHA explicit operation authorization' },
        { passed: nodeVersionPinned, detail: 'publish workflow pins Node 24 for Trusted Publishing' },
        { passed: actionsHistoryReadable, detail: 'publish workflow has read-only access to provider workflow-run history' },
        { passed: fullTagHistoryAvailable, detail: 'publish jobs fetch release-tag history for changelog preservation checks' },
        { passed: tagVersionGuard, detail: 'validate job has fail-closed tag/version guard' },
        { passed: validateDropsEphemeralTagRef, detail: 'validate job removes its ephemeral local tag ref before release uniqueness proof' },
        { passed: ciCommitBound, detail: 'validate job requires successful CI for the exact release commit' },
        { passed: releaseNpmPinned, detail: 'release jobs pin npm CLI 11.15.0' },
        { passed: candidatePackAndUpload, detail: 'validate job packs, smokes, and uploads the digest-bound release candidate' },
        { passed: validateJobContract, detail: 'validate job checks tag/version, CI, release proof, and candidate tarball' },
        { passed: publishSanityGuard, detail: 'publish job has fail-closed package and npm CLI sanity guard' },
        { passed: publishDropsEphemeralTagRef, detail: 'publish job removes its ephemeral local tag ref before release uniqueness proof' },
        { passed: publishUsesValidatedCandidate, detail: 'publish job verifies and stages the exact validated tarball without rebuilding' },
        { passed: publishJobContract, detail: 'publish job is npm-release environment bound and uses id-token OIDC staged publishing' },
        { passed: tokenlessOidc, detail: 'publish workflow avoids npm tokens, --provenance override, and self-hosted runners' }
    ]);
}

export function validateTrustedPublishDocsContract(repoRoot: string, version: string | null): ReleaseContractResult {
    const releaseReadiness = readTextFileIfExists(path.join(repoRoot, 'docs', 'release-readiness.md')) || '';
    const runMethods = readTextFileIfExists(path.join(repoRoot, 'docs', 'run-methods.md')) || '';
    const platformDocs = readTextFileIfExists(path.join(repoRoot, 'docs', 'node-platform-foundation.md')) || '';
    const targetVersion = version || 'unknown';
    const versionCommand = `npx --yes garda-agent-orchestrator@${targetVersion} --version`;

    const checklistDocumentsTrustedPublishing = [
        `## ${targetVersion}`,
        'Explicit manual Publish',
        'stage-publish',
        '`security_run_id`',
        'Trusted Publishing',
        '`publish.yml`',
        '`npm-release`',
        'release-tag restricted',
        '`Shubchynskyi`',
        '`garda-agent-orchestrator`',
        '`npm stage publish`',
        'npm-side staged approval',
        'Require two-factor authentication and disallow tokens',
        versionCommand
    ].every((marker) => releaseReadiness.includes(marker));
    const runbookDocumentsOperatorSetup = [
        '.github/workflows/publish.yml',
        'npm-release',
        'selected deployment branches/tags',
        'v*',
        'Trusted Publisher',
        'Garda-Studio',
        'publish.yml',
        'npm staged publishing approval',
        'Require two-factor authentication and disallow tokens',
        'npm stage publish'
    ].every((marker) => runMethods.includes(marker));
    const platformDocsNameManualRelease = [
        'Manual npm staged publishing',
        'workflow_dispatch',
        'stage-publish',
        '.github/workflows/publish.yml',
        'npm Trusted Publishing',
        'npm staged approval',
        'v*',
        'OIDC',
        'npm stage publish'
    ].every((marker) => platformDocs.includes(marker));

    return summarizeContractChecks([
        { passed: checklistDocumentsTrustedPublishing, detail: `docs/release-readiness.md records ${targetVersion} Trusted Publishing readiness` },
        { passed: runbookDocumentsOperatorSetup, detail: 'docs/run-methods.md documents GitHub Environment and npm Trusted Publisher setup' },
        { passed: platformDocsNameManualRelease, detail: 'docs/node-platform-foundation.md names the manual OIDC release path' }
    ]);
}

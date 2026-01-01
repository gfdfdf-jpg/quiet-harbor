import * as path from 'node:path';

import { hasReviewedSecurityWorkflow } from './candidate-readiness';
import { summarizeContractChecks, type ReleaseContractResult } from './contract-checks';
import { readTextFileIfExists } from './shared';
import {
    blockHasNonCommentLine,
    getWorkflowJobBlockUnderJobs,
    getWorkflowNamedStepBlock,
    getWorkflowUseStepBlock,
    getYamlKeyBlock,
    workflowSourceContractSha256,
    workflowStructuralBlockContractSha256
} from './workflow-blocks';
import { extractWorkflowRunScripts } from './workflow-run-scripts';
import { hasReviewedManualSelector, readWorkflowForReadiness } from './workflow-source';

// Bind all manual workflow bytes, including executable scalar comments, while
// permitting CRLF and canonical quoting of the exact reviewed action pins.
const TRUSTED_SECRET_WORKFLOW_CONTRACT_SHA256 = 'f4672aff59bc5ab3558f28c670abb360c1b75ddf4d34b72e429c80b7bf40e38b';
const TRUSTED_SBOM_WORKFLOW_CONTRACT_SHA256 = 'f73eab636918fd22d13607fadcf433291095071c420c477d26f1347e934aa408';

const TRUSTED_GITLEAKS_JOB_CONTRACT = [
    'gitleaks:',
    '  name: Gitleaks',
    '  runs-on: ubuntu-latest',
    '  needs: [authorize]',
    "  if: ${{ !cancelled() && needs.authorize.result == 'success' && fromJSON(needs.authorize.outputs.selection).jobs['gitleaks'].enabled }}",
    '  steps:',
    '    - uses: actions/checkout@v7.0.0',
    '      with:',
    '        ref: ${{ github.sha }}',
    '        persist-credentials: false',
    '        fetch-depth: 0',
    '    - name: Install Gitleaks CLI',
    '      shell: bash',
    '      env:',
    "        GITLEAKS_VERSION: '8.30.1'",
    "        GITLEAKS_SHA256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'",
    '      run: |',
    '        set -euo pipefail',
    '        install_dir="$(mktemp -d "${RUNNER_TEMP}/gitleaks.XXXXXX")"',
    '        archive="gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"',
    '        curl --fail --silent --show-error --location --retry 3 \\',
    '          "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${archive}" \\',
    '          --output "${install_dir}/${archive}"',
    "        printf '%s  %s\\n' \"$GITLEAKS_SHA256\" \"${install_dir}/${archive}\" | sha256sum --check --strict",
    '        tar -xzf "${install_dir}/${archive}" -C "$install_dir" gitleaks',
    '        chmod +x "${install_dir}/gitleaks"',
    '        echo "$install_dir" >> "$GITHUB_PATH"',
    '    - name: Scan for secrets',
    '      shell: bash',
    '      run: gitleaks git --config .gitleaks.toml --redact --exit-code 1 .'
].join('\n');

const TRUSTED_SBOM_IDENTITY_STEP_CONTRACT = [
    '- name: Record SBOM toolchain identity',
    '  shell: bash',
    '  run: |',
    "    node - <<'NODE' > sbom-toolchain.json",
    "    const { createHash } = require('node:crypto');",
    "    const { readFileSync } = require('node:fs');",
    "    const manifest = require('./package.json');",
    "    const lock = require('./package-lock.json');",
    "    const installed = require('./node_modules/@cyclonedx/cyclonedx-npm/package.json');",
    "    const locked = lock.packages['node_modules/@cyclonedx/cyclonedx-npm'];",
    "    if (!locked?.integrity || manifest.devDependencies['@cyclonedx/cyclonedx-npm'] !== installed.version || locked.version !== installed.version) {",
    "      throw new Error('SBOM generator does not match the locked dev dependency');",
    '    }',
    "    const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');",
    '    process.stdout.write(JSON.stringify({',
    '      generator: { name: installed.name, version: installed.version, integrity: locked.integrity },',
    "      lockfile_sha256: sha256('package-lock.json'),",
    "      sbom_sha256: sha256('sbom.cdx.json')",
    "    }, null, 2) + '\\n');",
    '    NODE'
].join('\n');

function isSbomToolLocked(repoRoot: string): boolean {
    try {
        const manifest = JSON.parse(readTextFileIfExists(path.join(repoRoot, 'package.json')) || 'null');
        const lock = JSON.parse(readTextFileIfExists(path.join(repoRoot, 'package-lock.json')) || 'null');
        const declaredVersion = manifest?.devDependencies?.['@cyclonedx/cyclonedx-npm'];
        const lockedVersion = lock?.packages?.['node_modules/@cyclonedx/cyclonedx-npm']?.version;
        const lockedIntegrity = lock?.packages?.['node_modules/@cyclonedx/cyclonedx-npm']?.integrity;
        return typeof declaredVersion === 'string'
            && /^\d+\.\d+\.\d+$/u.test(declaredVersion)
            && lock?.packages?.['']?.devDependencies?.['@cyclonedx/cyclonedx-npm'] === declaredVersion
            && lockedVersion === declaredVersion
            && typeof lockedIntegrity === 'string'
            && /^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(lockedIntegrity)
            && manifest?.scripts?.['sbom:generate'] === 'cyclonedx-npm --output-file sbom.cdx.json --spec-version 1.5 --output-reproducible';
    } catch {
        return false;
    }
}

function matchesBlockContract(block: string | null, contract: string): boolean {
    return workflowStructuralBlockContractSha256(block) === workflowStructuralBlockContractSha256(contract);
}

function isSbomWorkflowReviewed(sourceWorkflow: string, workflow: string): boolean {
    const uploadStep = getWorkflowUseStepBlock(workflow, 'actions/upload-artifact@v7.0.1');
    const uploadWith = getYamlKeyBlock(uploadStep, 'with');
    return workflowSourceContractSha256(sourceWorkflow) === TRUSTED_SBOM_WORKFLOW_CONTRACT_SHA256
        && matchesBlockContract(
            getWorkflowNamedStepBlock(workflow, 'Install dependencies'),
            '- name: Install dependencies\n  run: npm ci --ignore-scripts --no-fund --no-audit'
        )
        && matchesBlockContract(
            getWorkflowNamedStepBlock(workflow, 'Generate CycloneDX SBOM'),
            '- name: Generate CycloneDX SBOM\n  run: npm run sbom:generate'
        )
        && extractWorkflowRunScripts(workflow).length === 4
        && matchesBlockContract(
            getWorkflowNamedStepBlock(workflow, 'Record SBOM toolchain identity'),
            TRUSTED_SBOM_IDENTITY_STEP_CONTRACT
        )
        && uploadStep !== null
        && blockHasNonCommentLine(getYamlKeyBlock(uploadWith, 'path'), 'sbom.cdx.json')
        && blockHasNonCommentLine(getYamlKeyBlock(uploadWith, 'path'), 'sbom-toolchain.json')
        && blockHasNonCommentLine(uploadWith, 'if-no-files-found: error');
}

export function validateSecurityCiBaselineContract(repoRoot: string): ReleaseContractResult {
    const secretSourceWorkflow = readWorkflowForReadiness(repoRoot, 'secret-scanning.yml', true);
    const secretScanningWorkflow = readWorkflowForReadiness(repoRoot, 'secret-scanning.yml');
    const sbomSourceWorkflow = readWorkflowForReadiness(repoRoot, 'sbom.yml', true);
    const sbomWorkflow = readWorkflowForReadiness(repoRoot, 'sbom.yml');
    const branchProtection = readTextFileIfExists(path.join(repoRoot, 'docs', 'branch-protection.md')) || '';

    // Structural markers cannot replace the authoritative reviewed-source binding.
    const reviewedManualSecurity = hasReviewedSecurityWorkflow(repoRoot);
    const reviewedManualSelector = hasReviewedManualSelector(repoRoot);
    const gitleaksBlocking = reviewedManualSelector
        && workflowSourceContractSha256(secretSourceWorkflow) === TRUSTED_SECRET_WORKFLOW_CONTRACT_SHA256
        && matchesBlockContract(
            getWorkflowJobBlockUnderJobs(secretScanningWorkflow, 'gitleaks'),
            TRUSTED_GITLEAKS_JOB_CONTRACT
        );
    const sbomInformational = isSbomToolLocked(repoRoot)
        && reviewedManualSelector
        && isSbomWorkflowReviewed(sbomSourceWorkflow, sbomWorkflow);
    const requiredCheckGuidance = [
        'Release Security Required Checks',
        '| `CI` / release validation matrix | `blocking` |',
        '| `Security / npm audit` | `blocking` |',
        '| `Secret Scanning / Gitleaks` | `blocking` |',
        '| `Security / OSV Vulnerability Scan` | `informational` |',
        '| `SBOM / Generate SBOM` | `informational` |'
    ].every((marker) => branchProtection.includes(marker));
    const actionPinningDecision = [
        'GitHub Action pinning decision',
        'version-tag pinned',
        'not SHA-pinned',
        'future provenance or release-signing work'
    ].every((marker) => branchProtection.includes(marker));
    const updateSourcePolicyReporting = [
        'Update-source policy reporting',
        'NPM_REGISTRY_INTEGRITY_RECORDED',
        'TRUSTED_GIT_NO_RELEASE_SIGNATURE',
        'TRUST_OVERRIDE_UNVERIFIED'
    ].every((marker) => branchProtection.includes(marker));

    return summarizeContractChecks([
        { passed: reviewedManualSecurity, detail: 'blocking: security.yml npm audit high-severity gate present' },
        { passed: reviewedManualSecurity, detail: 'informational: security.yml OSV lockfile scan present' },
        { passed: gitleaksBlocking, detail: 'blocking: secret-scanning.yml gitleaks gate present' },
        { passed: sbomInformational, detail: 'informational: sbom.yml CycloneDX artifact generation present' },
        { passed: requiredCheckGuidance, detail: 'informational: branch protection required-check guidance labels retained security checks' },
        { passed: actionPinningDecision, detail: 'informational: GitHub Action pinning decision documented' },
        { passed: updateSourcePolicyReporting, detail: 'informational: update-source policy reporting statuses documented' }
    ]);
}

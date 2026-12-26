import * as crypto from 'node:crypto';
import * as path from 'node:path';

import { getRepoRoot } from '../build';
import { readTextFileIfExists } from './shared';

const TRUSTED_MANUAL_SELECTOR_SHA256 = '351512af57baaef0de80bc113895b4bdbb1b43ad203981e2bc9f1ae324d5a878';
const REVIEWED_WORKFLOW_ACTION_PINS: Readonly<Record<string, { version: string; readinessReference: string }>> = {
    'actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0': {
        version: 'v7.0.0',
        readinessReference: 'actions/checkout@v7.0.0'
    },
    'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38': {
        version: 'v6.5.0',
        readinessReference: 'actions/setup-node@v6'
    },
    'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a': {
        version: 'v7.0.1',
        readinessReference: 'actions/upload-artifact@v7.0.1'
    },
    'google/osv-scanner-action/.github/workflows/osv-scanner-reusable.yml@b77c075a1235514558f0eb88dbd31e22c45e0cd2': {
        version: 'v2.3.0',
        readinessReference: 'google/osv-scanner-action/.github/workflows/osv-scanner-reusable.yml@v2.3.0'
    }
};

interface WorkflowUseReference {
    lineIndex: number;
    line: string;
    reference: string;
    versionComment: string;
}

export function readWorkflowForReadiness(repoRoot: string, fileName: string, preserveReviewedPins = false): string {
    const workflow = readTextFileIfExists(path.join(repoRoot, '.github', 'workflows', fileName)) || '';
    const scanner = require(path.join(getRepoRoot(), 'scripts', 'validate-workflow-references.cjs')) as {
        scanWorkflowUses: (content: string) => WorkflowUseReference[];
    };
    const lines = workflow.split(/(\r?\n)/u);
    for (const use of scanner.scanWorkflowUses(workflow)) {
        const reviewedPin = REVIEWED_WORKFLOW_ACTION_PINS[use.reference];
        if (reviewedPin?.version !== use.versionComment) {
            continue;
        }
        const prefix = /^([ \t]*(?:-[ \t]+)?(?:uses|'uses'|"uses")[ \t]*:[ \t]*)/u.exec(use.line)?.[1];
        if (prefix) {
            // Canonical quoting may vary, but a source contract still binds the exact
            // immutable pin and reviewed version instead of accepting a mutable tag.
            const reference = preserveReviewedPins
                ? `${use.reference} # ${use.versionComment}`
                : reviewedPin.readinessReference;
            lines[use.lineIndex * 2] = `${prefix.replace(/(?:'uses'|"uses")(?=[ \t]*:)/u, 'uses')}${reference}`;
        }
    }
    return lines.join('');
}

export function hasReviewedManualSelector(repoRoot: string): boolean {
    const selectorSource = readTextFileIfExists(path.join(repoRoot, 'scripts', 'manual-workflow-authorization.cjs')) || '';
    return crypto.createHash('sha256').update(selectorSource).digest('hex') === TRUSTED_MANUAL_SELECTOR_SHA256;
}

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertExistingPathIdentity, bindContainedDestination, removeContainedPath } from '../../core/contained-filesystem';
import { ALL_AGENT_ENTRYPOINT_FILES } from '../../core/constants';
import { RETIRED_PROVIDER_ORCHESTRATOR_PROFILES } from '../../core/provider-registry';

type RetiredProfile = keyof typeof RETIRED_PROVIDER_ORCHESTRATOR_PROFILES;

// Fingerprints of the previously shipped templates (2.0 pre-retirement, 1.4.4, 1.4.3) in installed
// and source CLI modes; 1.4.3 renders the same text in both modes.
// Only the generated canonical entrypoint and line endings vary between installations.
const SHIPPED_HASHES: Record<RetiredProfile, readonly string[]> = {
    '.github/agents/orchestrator.md': [
        'df9979984b2505e815053e97231fc2061fcc365d88d55f29b5126881572a3732',
        'fc914e850083e27d6f67ee8d66c665aaabf23553b0ce5b828ad25c1d8fcaf981',
        '7b4df5b8c2e337758e05272ae3663eb5a3c297811225681c1fb3c318024ac579',
        'a0ad230d43fb5bbb48f1c0fe36c0bd4d3dff6f2463eba1f58d24814601bcde31',
        '18892810bdeac028db8bf0eff478f1b85196e1cce6df25840ab24962cfdf3375'
    ],
    '.junie/agents/orchestrator.md': [
        '94c7b89cad6dd0504ce59fdb1a7323c9701595a7b3f4c8a60fbada85426ed1b5',
        '31308ac059eb5298da7086c5df64c1a4ac5ec1ef53d1543b6563160227ee7251',
        'e1bd0591c3f7e4a876f88bf6b7815c5af9f0b2e1a21e89af185ad483b026046a',
        'e8d5213c84338f7783f9f4c0d003da735b8c5a5b7031b1a13131af1e593aaed8',
        '22a842e58505763ee37afdccd5a0771064092556f7ce7c0be30ba536956949e8'
    ]
};

function isShippedCopy(profile: RetiredProfile, content: string): boolean {
    let text = content.replace(/\r\n/gu, '\n').replace(/\n$/u, '');
    const entrypoint = /^Canonical source of truth for agent workflow rules: `([^`]+)`\.$/mu.exec(text)?.[1];
    if (!entrypoint || !ALL_AGENT_ENTRYPOINT_FILES.includes(entrypoint)) return false;
    for (const [prefix, suffix] of [
        ['Canonical source of truth for agent workflow rules: ', '.'],
        ['Hard stop: first open ', ', `TASK.md`, and `.agents/workflows/start-task.md`.'],
        ['1. Read ', ' and its routing links before making changes.']
    ]) {
        text = text.replace(`\n${prefix}\`${entrypoint}\`${suffix}\n`, `\n${prefix}\`AGENTS.md\`${suffix}\n`);
    }
    return SHIPPED_HASHES[profile].includes(createHash('sha256').update(text).digest('hex'));
}

export function removeShippedRetiredProviderProfiles(root: string): void {
    for (const profile of Object.keys(SHIPPED_HASHES) as RetiredProfile[]) {
        const file = path.join(root, profile);
        const binding = (() => {
            try {
                return bindContainedDestination(root, file);
            } catch {
                // Keep copies whose path or ownership cannot be established.
                return null;
            }
        })();
        if (!binding || binding.missingAt || !fs.lstatSync(file).isFile()) continue;
        if (isShippedCopy(profile, fs.readFileSync(file, 'utf8'))) {
            assertExistingPathIdentity(binding);
            removeContainedPath(root, file);
        }
    }
}

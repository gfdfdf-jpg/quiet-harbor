import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { recoverPendingProfileFindingPolicyAudits } from '../../../../src/cli/commands/profile/profile-finding-policy-audit-journal';
import type { ProfilesData } from '../../../../src/cli/commands/profile/profile-types';

const REPO_ROOT = path.resolve(__dirname, '../../../../../');
const PROFILES = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'template', 'config', 'profiles.json'), 'utf8')
) as ProfilesData;
const COMMITTED_RECORD = JSON.stringify({
    event_source: 'profile-finding-policy-mutation',
    transaction_id: 'committed',
    transaction_state: 'COMMITTED'
});

function writeAudit(t: TestContext, content: string): { bundleRoot: string; auditPath: string } {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-policy-audit-'));
    t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));
    const auditPath = path.join(bundleRoot, 'runtime', 'profile-finding-policy-audit.jsonl');
    fs.mkdirSync(path.dirname(auditPath));
    fs.writeFileSync(auditPath, content, 'utf8');
    return { bundleRoot, auditPath };
}

test('profile policy audit recovery cuts off a torn last line and keeps the complete records', (t) => {
    const { bundleRoot, auditPath } = writeAudit(t, `${COMMITTED_RECORD}\n${COMMITTED_RECORD.slice(0, 20)}`);
    recoverPendingProfileFindingPolicyAudits(bundleRoot, PROFILES);
    assert.equal(fs.readFileSync(auditPath, 'utf8'), `${COMMITTED_RECORD}\n`);
});

test('profile policy audit recovery rejects a damaged earlier line without changing the file', (t) => {
    const content = `${COMMITTED_RECORD.slice(0, 20)}\n${COMMITTED_RECORD}\n`;
    const { bundleRoot, auditPath } = writeAudit(t, content);
    assert.throws(
        () => recoverPendingProfileFindingPolicyAudits(bundleRoot, PROFILES),
        /Profile policy audit contains invalid non-terminal JSON/u
    );
    assert.equal(fs.readFileSync(auditPath, 'utf8'), content);
});

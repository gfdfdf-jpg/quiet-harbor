import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { collectInstalledPackIssues } from '../../../src/runtime/skill-pack-validation';

test('installed pack issues name the pack for missing files and the skill for manifest contradictions', (t) => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-pack-validation-'));
    t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));
    const packRoot = path.join(bundleRoot, 'template', 'skill-packs', 'node-backend');
    fs.cpSync(path.resolve(__dirname, '../../../../template/skill-packs/node-backend'), packRoot, { recursive: true });
    const liveSkillsRoot = path.join(bundleRoot, 'live', 'skills');
    const skillRoot = path.join(liveSkillsRoot, 'node-backend');
    const issues = (packId = 'node-backend') => collectInstalledPackIssues(bundleRoot, liveSkillsRoot, packId);

    assert.deepEqual(issues('unknown'), ["Installed skill pack 'unknown' is not a known built-in pack."]);
    assert.deepEqual(issues(), ["Installed skill pack 'node-backend' is missing live skill directory 'node-backend'."]);

    fs.mkdirSync(skillRoot, { recursive: true });
    const missingInstructions = "Installed skill pack 'node-backend' is missing 'node-backend/SKILL.md'.";
    assert.deepEqual(issues(), ["Installed skill pack 'node-backend' is missing 'node-backend/skill.json'.", missingInstructions]);

    const manifestPath = path.join(skillRoot, 'skill.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ id: 'other', pack: 'elsewhere', summary: 'Fixture.', references: ['gone.md'] }), 'utf8');
    assert.deepEqual(issues(), [
        "Installed skill 'node-backend' declares id 'other' instead of 'node-backend'.",
        "Installed skill 'node-backend' declares pack 'elsewhere' instead of 'node-backend'.",
        "Installed skill 'node-backend' declares missing reference 'gone.md'.",
        missingInstructions
    ]);

    fs.writeFileSync(manifestPath, '{', 'utf8');
    const invalid = issues();
    assert.equal(invalid.length, 2);
    assert.match(invalid[0], /^Installed skill 'node-backend' has an invalid manifest: /u);
    assert.equal(invalid[1], missingInstructions);

    fs.cpSync(path.join(packRoot, 'skills', 'node-backend'), skillRoot, { recursive: true });
    assert.deepEqual(issues(), []);
});

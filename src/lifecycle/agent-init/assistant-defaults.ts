import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeContainedFile } from '../../core/contained-filesystem';
import { pathExists } from '../../core/filesystem';
import { applyAssistantAnswerLines } from '../../materialization/rule-materialization';
import { applyUsageAssistantDefaults } from '../../materialization/init/init-reporting-stage';

/** Carries the answered language and brevity into the live files that state them; every other line keeps its bytes. */
export function syncAssistantDefaults(bundleRoot: string, language: string, brevity: string): void {
    const refresh = (relativePath: string, apply: (content: string) => string): void => {
        const filePath = path.join(bundleRoot, 'live', relativePath);
        if (!pathExists(filePath)) return;
        const content = fs.readFileSync(filePath, 'utf8');
        const updated = apply(content);
        if (updated !== content) writeContainedFile(bundleRoot, filePath, updated);
    };
    refresh('docs/agent-rules/00-core.md', content => applyAssistantAnswerLines(content, language, brevity));
    refresh('USAGE.md', content => applyUsageAssistantDefaults(content, language, brevity));
}

import * as path from 'node:path';
import { ensureContainedDirectory } from '../../core/contained-filesystem';
import { writeTextFile } from '../../core/filesystem';
import {
    PROJECT_MEMORY_READ_FIRST_FILE_NAMES,
    PROJECT_MEMORY_SUMMARY_RULE_RELATIVE_PATH,
    buildProjectMemoryLiveRelativePath,
    resolveProjectMemoryBootstrapReportPath
} from '../../core/project-memory';
import {
    seedProjectMemoryFromTemplate,
    validateSeededProjectMemory,
    writeProjectMemoryBootstrapReport
} from '../../materialization/project-memory-builder';
import { generateProjectMemorySummary } from '../../materialization/rule-materialization';

function toBundleRelativePath(bundleRoot: string, filePath: string): string {
    return path.relative(bundleRoot, filePath).replace(/\\/g, '/');
}

function buildProjectMemoryWarnings(seedResult: ReturnType<typeof seedProjectMemoryFromTemplate>, validation: ReturnType<typeof validateSeededProjectMemory>): string[] {
    const warnings: string[] = [];
    const addWarning = (warning: string): void => {
        if (!warnings.includes(warning)) {
            warnings.push(warning);
        }
    };

    if (seedResult.missingTemplateFiles.length > 0) {
        addWarning(`Project memory template files are missing: ${seedResult.missingTemplateFiles.join(', ')}. Restore template/docs/project-memory and rerun agent-init.`);
    }
    for (const issue of validation.issues) {
        if (issue.code === 'project_memory_placeholder_heavy') {
            addWarning('Project memory is seeded but not project-specific. Finish AGENT_INIT_PROMPT memory enrichment before declaring the workspace ready.');
            continue;
        }
        const fileSuffix = issue.file ? ` ${issue.file}` : '';
        addWarning(`${issue.code}${fileSuffix}: ${issue.message}`);
    }

    return warnings;
}

export function bootstrapProjectMemory(bundleRoot: string, timestampIso: string) {
    const templateRoot = path.join(bundleRoot, 'template');
    const liveRoot = path.join(bundleRoot, 'live');
    ensureContainedDirectory(bundleRoot, liveRoot);
    const seedResult = seedProjectMemoryFromTemplate({ templateRoot, liveRoot });
    const summaryPath = path.join(bundleRoot, PROJECT_MEMORY_SUMMARY_RULE_RELATIVE_PATH);
    const summary = generateProjectMemorySummary(seedResult.projectMemoryDir, timestampIso);
    writeTextFile(summaryPath, summary);
    const validation = validateSeededProjectMemory(seedResult, { mode: 'strict' });
    const reportResult = writeProjectMemoryBootstrapReport({
        bundleRoot,
        timestampIso,
        seedResult,
        validation,
        summaryPath
    });
    const missingOrUnseededFiles = new Set([
        ...seedResult.missingTemplateFiles,
        ...validation.missingFiles
    ]);

    const initialized = missingOrUnseededFiles.size === 0;
    const validated = validation.passed && validation.issues.length === 0;

    return {
        // Contract: initialized is file presence after seed/preserve; validated is strict content readiness.
        initialized,
        validated,
        mode: validation.mode,
        dir: buildProjectMemoryLiveRelativePath(),
        readFirst: PROJECT_MEMORY_READ_FIRST_FILE_NAMES.map((fileName) => buildProjectMemoryLiveRelativePath(fileName)),
        summaryRule: PROJECT_MEMORY_SUMMARY_RULE_RELATIVE_PATH,
        bootstrapReport: toBundleRelativePath(bundleRoot, reportResult.path || resolveProjectMemoryBootstrapReportPath(bundleRoot)),
        warnings: buildProjectMemoryWarnings(seedResult, validation)
    };
}

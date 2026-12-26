import * as fs from 'node:fs';
import type { ProjectDiscovery, ProjectDiscoveryOptions, StackEvidence } from './project-discovery/discovery-contracts';
import { getExcludedTopLevelDirs } from './project-discovery/discovery-exclusions';
import { resolveNodeScriptCommands } from './project-discovery/node-project-commands';
import { listProjectFiles } from './project-discovery/project-file-list';
import {
    resolveSuggestedCompileGateCommands,
    resolveSuggestedFullSuiteValidationCommands
} from './project-discovery/suggested-commands';

export type { ProjectDiscovery, ProjectDiscoveryOptions } from './project-discovery/discovery-contracts';
export { getExcludedPathFragments, getExcludedTopLevelDirs } from './project-discovery/discovery-exclusions';
export { buildDiscoveryOverlaySection, buildProjectDiscoveryLines } from './project-discovery/discovery-report';
export { readNodePackageDependencies } from './project-discovery/node-project-commands';
export {
    resolveSuggestedCompileGateCommands,
    resolveSuggestedFullSuiteValidationCommand,
    resolveSuggestedFullSuiteValidationCommands
} from './project-discovery/suggested-commands';

interface StackSignal {
    name: string;
    pattern: RegExp;
}

export const STACK_SIGNALS: readonly StackSignal[] = Object.freeze([
    { name: 'Node.js or JavaScript', pattern: /(^|\/)package\.json$/ },
    { name: 'TypeScript', pattern: /(^|\/)tsconfig(\.[^/]+)?\.json$/ },
    { name: 'Java or JVM', pattern: /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/ },
    { name: 'Python', pattern: /(^|\/)(?:pyproject\.toml|requirements(?:\.txt|-dev\.txt)?)$/ },
    { name: 'Go', pattern: /(^|\/)go\.mod$/ },
    { name: 'Rust', pattern: /(^|\/)Cargo\.toml$/ },
    { name: '.NET', pattern: /\.(sln|slnx|csproj|fsproj|vbproj)$/ },
    { name: 'PHP', pattern: /(^|\/)composer\.json$/ },
    { name: 'Ruby', pattern: /(^|\/)Gemfile$/ },
    { name: 'Scala', pattern: /(^|\/)build\.sbt$/ },
    { name: 'Elixir', pattern: /(^|\/)mix\.exs$/ },
    { name: 'Swift', pattern: /(^|\/)Package\.swift$/ },
    { name: 'Dart or Flutter', pattern: /(^|\/)pubspec\.yaml$/ },
    { name: 'C or C++', pattern: /(^|\/)(?:CMakeLists\.txt|meson\.build|conanfile\.(?:txt|py)|vcpkg\.json)$/ },
    { name: 'Containerization', pattern: /(^|\/)Dockerfile(\..+)?$|(^|\/)docker-compose(\.[^/]+)?\.ya?ml$/ }
]);

function collectStackEvidence(files: readonly string[]): StackEvidence[] {
    const stackEvidence: StackEvidence[] = [];
    for (const signal of STACK_SIGNALS) {
        const matches = files.filter((f: string) => signal.pattern.test(f)).slice(0, 8);
        if (matches.length > 0) {
            stackEvidence.push({
                name: signal.name,
                matches
            });
        }
    }
    return stackEvidence;
}

function listTopLevelDirectories(targetRoot: string): string[] {
    try {
        return fs.readdirSync(targetRoot, { withFileTypes: true })
            .filter((e) => e.isDirectory() && !getExcludedTopLevelDirs().has(e.name))
            .map((e) => e.name)
            .sort();
    } catch {
        return [];
    }
}

export function getProjectDiscovery(targetRoot: string, options: ProjectDiscoveryOptions = {}): ProjectDiscovery {
    const { source, files, diagnostics } = listProjectFiles(targetRoot, options);
    const stackEvidence = collectStackEvidence(files);
    const topLevelDirectories = listTopLevelDirectories(targetRoot);
    const suggestedFullSuiteValidationCommands = resolveSuggestedFullSuiteValidationCommands(targetRoot);
    const suggestedCommands = [
        ...suggestedFullSuiteValidationCommands,
        ...resolveNodeScriptCommands(targetRoot, ['lint', 'build'])
    ];

    return {
        source,
        fileCount: files.length,
        diagnostics: [...new Set(diagnostics)].sort(),
        detectedStacks: [...new Set(stackEvidence.map(({ name }) => name))].sort(),
        stackEvidence,
        topLevelDirectories: [...new Set(topLevelDirectories)].sort(),
        rootFiles: files.filter((filePath: string) => !filePath.includes('/')).slice(0, 20),
        runtimePathHints: collectRuntimePathHints(files),
        suggestedCommands: [...new Set(suggestedCommands)].sort(),
        suggestedCompileGateCommands: resolveSuggestedCompileGateCommands(targetRoot),
        suggestedFullSuiteValidationCommand: suggestedFullSuiteValidationCommands.length === 1
            ? suggestedFullSuiteValidationCommands[0]! : null,
        suggestedFullSuiteValidationCommands,
        relativeFiles: files,
        sampleFiles: files.slice(0, 40)
    };
}

export function collectRuntimePathHints(relativeFiles: string[]): string[] {
    const runtimeRootTokens = new Set(['src', 'app', 'apps', 'backend', 'frontend', 'web', 'api', 'services', 'packages']);
    const hints: string[] = [];
    const seen = new Set<string>();

    for (const filePath of relativeFiles) {
        const segments = String(filePath || '').split('/').filter(Boolean);
        if (segments.length < 2) {
            continue;
        }

        let hint = null;
        const first = segments[0].toLowerCase();
        const second = segments[1].toLowerCase();

        if (runtimeRootTokens.has(first)) {
            hint = `${segments[0]}/`;
        } else if (runtimeRootTokens.has(second)) {
            hint = `${segments[0]}/${segments[1]}/`;
        }

        if (hint && !seen.has(hint)) {
            seen.add(hint);
            hints.push(hint);
        }

        if (hints.length >= 20) {
            break;
        }
    }

    return hints;
}

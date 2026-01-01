import * as path from 'node:path';
import { bindContainedDestination } from '../../../../core/contained-filesystem';
import { readGitTreeEntriesForPaths, runGitBinary, splitNulList } from '../../../../core/git-helpers';
import { readValidationFile } from '../../../../core/project-validation-identity';
import { validationPathKey } from '../../../../core/validation-relative-path';
import { matchAnyRegex } from '../../../../gate-runtime/text-utils';
import { getClassificationConfig } from '../../../../gates/preflight/classify-change-config';
import { isProjectInstructionPath } from '../../../../gates/preflight/classify-change-doc-safety';
import { isReviewRemediationFixtureDataPath,
    isTestConfigurationPath, isTestLikeRemediationPath } from '../../../../gates/review-remediation/review-remediation-scope-boundary';
import { CODE_EXTENSION_GROUP, DEFAULT_INFRA_TRIGGER_REGEXES } from '../../../../policy/default-path-regexes';

const REPAIR_SOURCE_PATH = new RegExp('\\.' + CODE_EXTENSION_GROUP + '$', 'iu');
const GIT_TIMEOUT = { timeoutMs: 10000 };

export function isProjectIgnoreFile(file: string): boolean {
    return !path.win32.isAbsolute(file) && !file.includes('\\') && /^(?:[^./:][^/:]*\/)*\.gitignore$/u.test(file);
}

/** Git reports the winning rule, including nested ignore files. Never edit it on the agent's behalf. */
export function projectIgnoreRules(repoRoot: string, files: string[]): Map<string, string> {
    const rules = new Map<string, string>();
    if (!files.length) return rules;
    const fields = splitNulList(runGitBinary(repoRoot, ['check-ignore', '--verbose', '-z', '--stdin'], {
        ...GIT_TIMEOUT, input: files.join('\0') + '\0', allowFailure: true, allowedFailureExitCodes: [1]
    }));
    for (let i = 0; i + 3 < fields.length; i += 4) {
        const [source, line, pattern, file] = fields.slice(i, i + 4);
        if (isProjectIgnoreFile(source) && !pattern.startsWith('!') && /^\d+$/u.test(line)) {
            rules.set(file, file + ': ignored by Git at ' + source + ':' + line + ': ' + JSON.stringify(pattern)
                + '. Include ' + source + ' in the task if needed, narrow only this rule for the required path, '
                + 'then recheck visibility and classify the change. Never force-add ignored files.');
        }
    }
    return rules;
}

export function refuseScopeExpansion(problem: string): never {
    throw new Error('Automatic scope expansion refused: ' + problem);
}

export interface RepairPathRoles {
    isTest: (file: string) => boolean;
    isCodeLike: (file: string) => boolean;
    /** Admission binds test data to the same evidence as code. It does not grant a reduced review. */
    isTestResource: (file: string) => boolean;
    isRestricted: (file: string) => boolean;
}

export function readRepairPathRoles(repoRoot: string): RepairPathRoles {
    const classification = getClassificationConfig(repoRoot);
    const isTest = (file: string) => isTestLikeRemediationPath(file, classification.test_trigger_regexes, classification.file_roles);
    return {
        isTest,
        isCodeLike: file => matchAnyRegex(file, classification.code_like_regexes, { caseInsensitive: true }),
        isTestResource: file => isTest(file) && (!REPAIR_SOURCE_PATH.test(file) || isReviewRemediationFixtureDataPath(file)),
        isRestricted: file => file.split('/').some(part => part.startsWith('.')) || isProjectInstructionPath(file)
            || /(?:^|\/)(?:GEMINI|QWEN)\.md$/iu.test(file)
            || isTestConfigurationPath(file)
            || matchAnyRegex(file, [...DEFAULT_INFRA_TRIGGER_REGEXES, ...classification.infra_trigger_regexes], { caseInsensitive: true })
    };
}

export interface WorkspaceProbe {
    /** Global Git arguments that keep custom conversion drivers from running. */
    gitRead: string[];
    index: string[];
    currentPaths: string[];
}

/** List the changed paths of an ordinary worktree. A staged-only task counts unstaged changes in the added files only. */
export function probeWorkspace(repoRoot: string, addedFiles: string[], stagedOnly: boolean): WorkspaceProbe {
    // A worktree diff can convert stat-dirty paths. In this auto-scope probe, never hand bytes to configured drivers.
    const drivers = splitNulList(runGitBinary(repoRoot,
        ['config', '--includes', '--null', '--name-only', '--get-regexp', '^filter[.].*[.](clean|process)$'],
        { ...GIT_TIMEOUT, allowFailure: true, allowedFailureExitCodes: [1] }));
    if (drivers.some(key => !/^filter\.[\w.-]+\.(?:clean|process)$/u.test(key)))
        return refuseScopeExpansion('cannot isolate custom Git conversions for the workspace probe.');
    const gitRead = ['--no-optional-locks', '-c', 'core.fsmonitor=false',
        ...[...new Set(drivers)].flatMap(key => ['-c', key + '='])];
    // Do not infer a complete ordinary worktree from a sparse/hidden index or a nested Git repository.
    const index = splitNulList(runGitBinary(repoRoot, [...gitRead, 'ls-files', '--no-recurse-submodules', '-v', '--stage', '-z'], GIT_TIMEOUT));
    if (index.some(entry => !/^H (?:100644|100755|120000) [a-f0-9]+ 0\t/u.test(entry)))
        return refuseScopeExpansion('hidden index flags, unresolved index entries or gitlinks require the existing operator path.');
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z'];
    const currentPaths = splitNulList(runGitBinary(repoRoot, [...gitRead, ...diff, '--cached'], GIT_TIMEOUT));
    const additions = new Set(addedFiles.map(validationPathKey));
    const unstaged = splitNulList(runGitBinary(repoRoot, [...gitRead, ...diff], GIT_TIMEOUT));
    currentPaths.push(...unstaged.filter(file => !stagedOnly || additions.has(validationPathKey(file))));
    currentPaths.push(...splitNulList(runGitBinary(repoRoot,
        [...gitRead, 'ls-files', '--others', '--exclude-standard', '-z'], GIT_TIMEOUT))
        .filter(file => !stagedOnly || additions.has(validationPathKey(file))));
    return { gitRead, index, currentPaths };
}

/** Respect built-in Git checkout normalization, without explicitly invoking a custom clean driver. */
function normalizesToObject(repoRoot: string, gitRead: string[], file: string, bytes: Buffer, objectId: string): boolean {
    const attrs = splitNulList(runGitBinary(repoRoot, [...gitRead, 'check-attr', '-z', '--all', '--', file], GIT_TIMEOUT));
    // A direct attribute query's "unset" and "unspecified" text can also be literal driver names.
    return attrs.length % 3 === 0 && !attrs.some((value, i) => i % 3 === 0 ? value !== file : i % 3 === 1 && value === 'filter')
        && runGitBinary(repoRoot, [...gitRead, 'hash-object', '--path=' + file, '--stdin'],
            { ...GIT_TIMEOUT, input: bytes }).toString('utf8').trim() === objectId;
}

/** Bind each added path to its unchanged tracked bytes, or to its absence when the diagnosis allows new files. */
export function readCandidateHashes(input: {
    repoRoot: string; addedFiles: string[]; projectFiles: boolean; gitRead: string[]; roles: RepairPathRoles;
}): Record<string, string> {
    const { repoRoot, gitRead, roles } = input;
    const entries = readGitTreeEntriesForPaths(repoRoot, 'HEAD', input.addedFiles);
    return Object.fromEntries(input.addedFiles.map(file => {
        const entry = entries.get(file);
        const eligible = input.projectFiles || REPAIR_SOURCE_PATH.test(file) || roles.isTestResource(file);
        if (!input.projectFiles && (roles.isRestricted(file) || (roles.isTestResource(file) && entry && entry.mode !== '100644')))
            return refuseScopeExpansion('test configuration, instructions and executable resources require approval: ' + file);
        // Bind absence just like file contents. Publication repeats this check under the append lock.
        if (!entry && eligible) {
            const target = bindContainedDestination(repoRoot, path.resolve(repoRoot, file));
            if (target.missingAt && !runGitBinary(repoRoot, [...gitRead, 'check-ignore', '--', file],
                { ...GIT_TIMEOUT, allowFailure: true, allowedFailureExitCodes: [1] }).length)
                return [file, 'absent'] as const;
        }
        if (!entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !eligible)
            return refuseScopeExpansion('candidate is not an unchanged ordinary tracked file: ' + file);
        const candidate = readValidationFile(repoRoot, file, 8 * 1024 * 1024);
        const base = runGitBinary(repoRoot, ['cat-file', 'blob', entry.objectId], { maxBuffer: 8 * 1024 * 1024 });
        if (!candidate.bytes.equals(base) && !normalizesToObject(repoRoot, gitRead, file, candidate.bytes, entry.objectId))
            return refuseScopeExpansion('candidate differs from its tracked baseline after safe Git normalization: ' + file);
        return [file, candidate.identity.sha256] as const;
    }));
}

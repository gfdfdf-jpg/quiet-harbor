import * as path from 'node:path';
import { isPlainObject } from '../../core/config-merge';
import { pathExists } from '../../core/filesystem';
import { readJsonFile, writeJsonFile } from '../../core/json';
import {
    ORDINARY_DOC_PATHS_CONFIG_KEY,
    normalizeOrdinaryDocPathPatterns,
    parseOrdinaryDocPathList
} from '../../core/ordinary-doc-paths';
import { getProjectDiscovery } from '../../materialization/project-discovery';
import type { AgentInitState } from '../../runtime/agent-init-state';

function discoverOrdinaryDocPathCandidates(targetRoot: string): string[] {
    // These are inspection hints only. The agent evaluates content and the user confirms paths.
    const { relativeFiles } = getProjectDiscovery(targetRoot);
    return relativeFiles.filter(file =>
        /(?:^|[\/._ -])(?:changelog|plan|planning|roadmap|todo|backlog|notes|status|milestones?|release-notes|progress|changes-summary|task-map)(?:[._ -][^/]*)?\.(?:md|rst|adoc|txt)$/iu.test(file)
        && !/(?:^|[\/._ -])(?:api|contracts?|schema|security|runbooks?|operations|architecture|adr|decisions?|migrations?|config|tasks|auth|privacy|incident|deploy(?:ment)?|rollback|test(?:ing)?|acceptance|ops|infra(?:structure)?|compliance|production|release-process)(?:[\/._ -]|$)/iu.test(file)
        && !/(?:^|\/)\./u.test(file)
        && !/[*?,:\x00-\x1f\x7f]/u.test(file)
        && pathExists(path.join(targetRoot, file))
    );
}

function readPathsConfig(pathsConfigPath: string): Record<string, unknown> {
    if (!pathExists(pathsConfigPath)) {
        return {};
    }
    const parsed = readJsonFile(pathsConfigPath);
    return isPlainObject(parsed) ? parsed as Record<string, unknown> : {};
}

export function syncOrdinaryDocPathsConfig(
    targetRoot: string,
    bundleRoot: string,
    memoryReady: boolean,
    ordinaryDocPathsOption: unknown,
    previousState: Pick<AgentInitState, 'OrdinaryDocPathsConfirmed' | 'OrdinaryDocPaths'> | null
): {
    paths: string[];
    discovered: string[];
    confirmed: boolean;
    needsConfirmation: boolean;
    persisted: boolean;
    configPath: string;
    editHint: string;
} {
    const pathsConfigPath = path.join(bundleRoot, 'live', 'config', 'paths.json');
    const discovered = memoryReady ? discoverOrdinaryDocPathCandidates(targetRoot) : [];
    const rawConfig = readPathsConfig(pathsConfigPath);
    const hasConfirmedOption = memoryReady && ordinaryDocPathsOption !== undefined && ordinaryDocPathsOption !== null;
    const hasConfiguredKey = rawConfig[ORDINARY_DOC_PATHS_CONFIG_KEY] !== undefined;
    const previousConfirmed = previousState?.OrdinaryDocPathsConfirmed === true;
    const existingPaths = rawConfig[ORDINARY_DOC_PATHS_CONFIG_KEY] === undefined
        ? []
        : normalizeOrdinaryDocPathPatterns(
            rawConfig[ORDINARY_DOC_PATHS_CONFIG_KEY],
            `paths.${ORDINARY_DOC_PATHS_CONFIG_KEY}`,
            { allowScalar: true }
        );
    let paths: string[];
    if (hasConfirmedOption) {
        paths = parseOrdinaryDocPathList(ordinaryDocPathsOption, ORDINARY_DOC_PATHS_CONFIG_KEY);
    } else if (previousConfirmed && hasConfiguredKey) {
        paths = existingPaths;
    } else if (previousConfirmed) {
        paths = previousState!.OrdinaryDocPaths;
    } else {
        paths = hasConfiguredKey ? existingPaths : discovered;
    }

    const confirmed = hasConfirmedOption || previousConfirmed;
    const needsConfirmation = memoryReady && !confirmed;

    let persisted = false;
    if (hasConfirmedOption || (memoryReady && previousConfirmed && !hasConfiguredKey)) {
        writeJsonFile(pathsConfigPath, {
            ...rawConfig,
            [ORDINARY_DOC_PATHS_CONFIG_KEY]: paths
        });
        persisted = true;
    }

    return {
        paths,
        discovered,
        confirmed,
        needsConfirmation,
        persisted,
        configPath: pathsConfigPath,
        editHint: `Edit ${path.join('garda-agent-orchestrator', 'live', 'config', 'paths.json')} field ${ORDINARY_DOC_PATHS_CONFIG_KEY}.`
    };
}

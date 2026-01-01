import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { validateInitAnswers } from '../../schemas/init-answers';
import { ensureWithinRoot, validateTargetRoot } from '../common';
import { readVersionOrFallback } from './rollback-version-source';

/** The deployed workspace that a rollback to a version changes, with the answers that rebuild it. */
export interface VersionRollbackWorkspace {
    targetRoot: string;
    deployedBundleRoot: string;
    currentVersion: string;
    initAnswersPath: string;
    initAnswers: ReturnType<typeof validateInitAnswers>;
}

function readRollbackInitAnswers(initAnswersPath: string): ReturnType<typeof validateInitAnswers> {
    if (!pathExists(initAnswersPath)) {
        throw new Error(
            `Init answers artifact not found: ${initAnswersPath}. ` +
            'Version-based rollback requires init answers for re-materialization.'
        );
    }

    let initAnswers;
    try {
        initAnswers = JSON.parse(readTextFile(initAnswersPath));
    } catch (_e) {
        throw new Error(`Init answers artifact is not valid JSON: ${initAnswersPath}`);
    }
    return validateInitAnswers(initAnswers);
}

export function openVersionRollbackWorkspace(
    options: { targetRoot: string; bundleRoot: string; initAnswersPath?: string }
): VersionRollbackWorkspace {
    const { initAnswersPath = path.join(resolveBundleName(), 'runtime', 'init-answers.json') } = options;
    const targetRoot = validateTargetRoot(options.targetRoot, options.bundleRoot);
    const deployedBundleRoot = path.join(targetRoot, resolveBundleName());
    if (!pathExists(deployedBundleRoot)) {
        throw new Error(`Deployed bundle not found: ${deployedBundleRoot}`);
    }

    const currentVersion = readVersionOrFallback(path.join(deployedBundleRoot, 'VERSION'));

    const initAnswersResolvedPath = path.isAbsolute(initAnswersPath)
        ? initAnswersPath
        : path.resolve(targetRoot, initAnswersPath);
    ensureWithinRoot(targetRoot, initAnswersResolvedPath, 'Init answers path');
    return {
        targetRoot,
        deployedBundleRoot,
        currentVersion,
        initAnswersPath: initAnswersResolvedPath,
        initAnswers: readRollbackInitAnswers(initAnswersResolvedPath)
    };
}

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveInitAnswersRelativePathForTarget } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { isPathInsideRoot } from '../../core/paths';
import { validateInitAnswers } from '../../schemas/init-answers';
import { getBundlePath } from '../workspace-layout';
import type {
    InitAnswers,
    InitAnswersState,
    LiveVersionPayload,
    LiveVersionState
} from './status-types';

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function resolveInitAnswersPath(targetRoot: string, initAnswersPath?: string): string {
    let candidate = String(initAnswersPath || '').trim();
    if (!candidate) {
        candidate = resolveInitAnswersRelativePathForTarget(targetRoot);
    }
    if (!path.isAbsolute(candidate)) {
        candidate = path.join(targetRoot, candidate);
    }

    const fullPath = path.resolve(candidate);
    if (!isPathInsideRoot(targetRoot, fullPath)) {
        throw new Error(`InitAnswersPath must resolve inside TargetRoot '${targetRoot}'. Resolved path: ${fullPath}`);
    }
    return fullPath;
}

export function readInitAnswersSafe(
    targetRoot: string,
    initAnswersResolvedPath: string
): { answers: InitAnswers | null; error: string | null } {
    void targetRoot;
    if (!pathExists(initAnswersResolvedPath)) {
        return { answers: null, error: null };
    }

    try {
        const stats = fs.lstatSync(initAnswersResolvedPath);
        if (!stats.isFile()) {
            return {
                answers: null,
                error: `Init answers path is not a file: ${initAnswersResolvedPath}`
            };
        }
    } catch {
        return {
            answers: null,
            error: `Cannot stat init answers path: ${initAnswersResolvedPath}`
        };
    }

    try {
        const raw = readTextFile(initAnswersResolvedPath);
        if (!raw.trim()) {
            return {
                answers: null,
                error: `Init answers artifact is empty: ${initAnswersResolvedPath}`
            };
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return {
                answers: null,
                error: `Init answers artifact is not valid JSON: ${initAnswersResolvedPath}`
            };
        }

        return {
            answers: validateInitAnswers(parsed),
            error: null
        };
    } catch (error: unknown) {
        return {
            answers: null,
            error: getErrorMessage(error)
        };
    }
}

export function resolveInitAnswersState(targetRoot: string, initAnswersPath?: string): InitAnswersState {
    let resolvedPath: string;
    let resolveError: string | null = null;

    try {
        resolvedPath = resolveInitAnswersPath(targetRoot, initAnswersPath);
    } catch (error: unknown) {
        resolveError = getErrorMessage(error);
        resolvedPath = resolveInitAnswersPath(
            targetRoot,
            resolveInitAnswersRelativePathForTarget(targetRoot)
        );
    }

    const present = pathExists(resolvedPath) && fs.lstatSync(resolvedPath).isFile();
    if (!present) {
        return {
            resolvedPath,
            present: false,
            answers: null,
            error: resolveError
        };
    }

    const answersResult = readInitAnswersSafe(targetRoot, resolvedPath);
    return {
        resolvedPath,
        present: true,
        answers: answersResult.answers,
        error: resolveError || answersResult.error
    };
}

export function readLiveVersionState(livePath: string): LiveVersionState {
    const liveVersionPath = path.join(livePath, 'version.json');
    if (!pathExists(liveVersionPath)) {
        return { payload: null, error: null };
    }

    try {
        return {
            payload: JSON.parse(readTextFile(liveVersionPath)) as LiveVersionPayload,
            error: null
        };
    } catch (error: unknown) {
        return {
            payload: null,
            error: getErrorMessage(error)
        };
    }
}

export function resolveSourceOfTruth(
    answers: InitAnswers | null,
    liveVersion: LiveVersionPayload | null
): string | null {
    if (answers) {
        return answers.SourceOfTruth;
    }

    const liveSourceOfTruth = liveVersion && String(liveVersion.SourceOfTruth || '').trim();
    return liveSourceOfTruth ? liveSourceOfTruth : null;
}

export function resolveCommitGuard(live: LiveVersionPayload | null, answers: InitAnswers | null): boolean | null {
    if (live && typeof live.EnforceNoAutoCommit === 'boolean') return live.EnforceNoAutoCommit;
    return answers && typeof answers.EnforceNoAutoCommit === 'boolean' ? answers.EnforceNoAutoCommit : null;
}

/** The commit presentation needs this setting, not provider compliance or runtime history. */
export function readTaskCommitGuard(targetRoot: string, initAnswersPath?: string): boolean | null {
    const root = path.resolve(targetRoot);
    return resolveCommitGuard(readLiveVersionState(path.join(getBundlePath(root), 'live')).payload,
        resolveInitAnswersState(root, initAnswersPath).answers);
}

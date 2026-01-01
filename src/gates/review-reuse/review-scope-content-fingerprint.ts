import type { StagedBlobFingerprints } from '../../core/staged-index-fingerprints';
import { getSafeWorktreePathState, worktreeFileFrame } from '../workspace/worktree-path-state';

export function getDetectionSource(preflight: Record<string, unknown>): string {
    return String(preflight.detection_source || '').trim().toLowerCase();
}

export function usesStagedContent(preflight: Record<string, unknown>): boolean {
    const detectionSource = getDetectionSource(preflight);
    return detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked';
}

export interface ScopedContentFingerprint {
    fingerprint: string | null;
    missing: boolean;
}

export function getScopedContentFingerprint(
    repoRoot: string,
    preflight: Record<string, unknown>,
    relativePath: string,
    stagedBlobFingerprints?: Pick<StagedBlobFingerprints, 'get'>
): ScopedContentFingerprint {
    if (usesStagedContent(preflight)) {
        const stagedFingerprint = stagedBlobFingerprints?.get(relativePath) || null;
        if (stagedFingerprint) {
            return { fingerprint: stagedFingerprint, missing: false };
        }
        if (getDetectionSource(preflight) === 'git_staged_only') {
            return { fingerprint: null, missing: true };
        }
    }
    const state = getSafeWorktreePathState(repoRoot, relativePath);
    if (state.status === 'file') {
        return {
            fingerprint: state.sha256 ? `${worktreeFileFrame(state.mode)}:${state.sha256}` : null,
            missing: !state.sha256
        };
    }
    if (state.status === 'symbolic_link') {
        return {
            fingerprint: [
                'worktree:symlink',
                state.link_sha256 || 'UNHASHABLE',
                state.target_status || 'unknown',
                state.target_path || '',
                state.target_mode ?? 0,
                state.target_size ?? 0,
                state.target_sha256 || 'UNHASHABLE'
            ].join(':'),
            missing: state.target_status === 'file' && !state.target_sha256
        };
    }
    if (state.status === 'unreviewable_symlink') {
        return {
            fingerprint: [
                'worktree:unreviewable_symlink',
                state.link_sha256 || 'UNHASHABLE',
                state.target_status || 'unknown',
                state.target_path || '',
                state.target_mode ?? 0,
                state.target_size ?? 0
            ].join(':'),
            missing: false
        };
    }
    if (state.status === 'outside_repo') {
        return { fingerprint: 'worktree:outside_repo', missing: false };
    }
    if (state.status === 'directory') {
        return { fingerprint: state.nested_head ? `worktree:gitlink:${state.nested_head}` : 'worktree:directory', missing: false };
    }
    if (state.status === 'special') {
        return { fingerprint: `worktree:special:${state.mode ?? 0}:${state.size ?? 0}`, missing: false };
    }
    return { fingerprint: null, missing: true };
}

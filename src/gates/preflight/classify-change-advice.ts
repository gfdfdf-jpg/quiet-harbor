import { isPlainRecord } from '../../core/records';

export const FAST_PROFILE_SUGGESTION_PREFIX = 'Suggested profile: fast';

/** Advisory consumers require explicit negative classification signals. */
export function hasLowRiskClassifiedScope(triggers: unknown): boolean {
    return isPlainRecord(triggers)
        && !(Array.isArray(triggers.review_suggestions) && triggers.review_suggestions.length)
        && ['security', 'db', 'api', 'infra', 'dependency', 'performance', 'refactor',
            'protected_control_plane_changed', 'fast_path_sensitive_match'].every(key => triggers[key] === false)
        && ['db_weak_signal_files', 'db_ambient_signal_files'].every(key => {
            const files = triggers[key];
            return Array.isArray(files) && files.length === 0;
        });
}

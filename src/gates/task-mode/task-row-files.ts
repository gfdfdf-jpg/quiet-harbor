import type { TaskQueueEntry } from '../../core/task-queue-read';

/** The files whose whole repository path the title or the notes of the task row contain. */
export function selectFilesNamedInTaskRow(
    files: readonly string[], row: Pick<TaskQueueEntry, 'title' | 'notes'> | null
): string[] {
    const text = [row?.title, row?.notes].filter(Boolean).join('\n').replaceAll('\\', '/');
    // A name without a folder or an extension is an ordinary word, not a path.
    return text ? files.filter(file => /[/.]/u.test(file) && new RegExp(
        `(?<![\\p{L}\\p{N}_./@~+$-])(?:\\./)?${file.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}_/@~+$-]|\\.[\\p{L}\\p{N}_])`, 'u'
    ).test(text)) : [];
}

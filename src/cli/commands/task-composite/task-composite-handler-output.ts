import { format } from 'node:util';

export interface TaskCompositeOperationOutcome {
    passed: boolean;
    outputLines: string[];
}

export function splitOutputText(text: string): string[] {
    return text.split(/\r?\n/u).filter((line, index, lines) => line.length > 0 || index < lines.length - 1);
}

/**
 * Gate handlers invoked by the single-command CLI print directly (console.log or stdout). Preserve those messages in
 * composite JSON too. With `ownExitCode` the handler's exit status is read from a clean slate and the caller's status
 * is restored afterwards, so an earlier status can neither fail nor pass this step.
 */
export async function captureHandlerOutput(
    run: () => Promise<void>,
    options: { captureStdout?: boolean; ownExitCode?: boolean } = {}
): Promise<TaskCompositeOperationOutcome> {
    const outputLines: string[] = [];
    let pending = '';
    const originalLog = console.log;
    const originalWrite = process.stdout.write;
    const previousExitCode = process.exitCode;
    console.log = (...values: unknown[]) => outputLines.push(...splitOutputText(format(...values)));
    if (options.captureStdout) {
        process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
            pending += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
            const callback = rest.find((value): value is () => void => typeof value === 'function');
            callback?.();
            return true;
        }) as typeof process.stdout.write;
    }
    if (options.ownExitCode) process.exitCode = undefined;
    try {
        await run();
        if (pending) outputLines.push(...splitOutputText(pending));
        return { passed: !process.exitCode, outputLines };
    } finally {
        console.log = originalLog;
        process.stdout.write = originalWrite;
        if (options.ownExitCode) process.exitCode = previousExitCode;
    }
}

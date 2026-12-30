import * as path from 'node:path';

export const NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT = 24_000;

function estimateWindowsCommandLineArgChars(arg: string): number {
    if (arg.length > 0 && !/[ \t"]/u.test(arg)) {
        return arg.length;
    }
    let serializedChars = 2;
    let pendingBackslashes = 0;
    for (const char of arg) {
        if (char === '\\') {
            pendingBackslashes += 1;
        } else if (char === '"') {
            serializedChars += (pendingBackslashes * 2) + 2;
            pendingBackslashes = 0;
        } else {
            serializedChars += pendingBackslashes + char.length;
            pendingBackslashes = 0;
        }
    }
    return serializedChars + (pendingBackslashes * 2);
}

export function buildNodeTestFileArgs(repoRoot: string, selectedTestFiles: readonly string[]): string[] {
    const resolvedRepoRoot = path.resolve(repoRoot);
    return selectedTestFiles.map((file) => {
        const absoluteFile = path.isAbsolute(file)
            ? path.resolve(file)
            : path.resolve(resolvedRepoRoot, file);
        const relativeFile = path.relative(resolvedRepoRoot, absoluteFile);
        const isOutsideRepo = (
            relativeFile === '..'
            || relativeFile.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativeFile)
        );
        return relativeFile && !isOutsideRepo ? relativeFile : absoluteFile;
    });
}

export function estimateNodeTestArgChars(
    repoRoot: string,
    optionArgs: string[],
    selectedTestFiles: string[]
): number {
    const args = [
        process.execPath,
        '--test',
        ...optionArgs,
        ...buildNodeTestFileArgs(repoRoot, selectedTestFiles)
    ];
    return args.reduce(
        (total, arg, index) => total + estimateWindowsCommandLineArgChars(arg) + (index === 0 ? 0 : 1),
        0
    );
}

export function assertNodeTestArgCharsWithinLimit(
    repoRoot: string,
    optionArgs: string[],
    selectedTestFiles: string[]
): void {
    const estimatedArgChars = estimateNodeTestArgChars(repoRoot, optionArgs, selectedTestFiles);
    if (estimatedArgChars <= NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT) {
        return;
    }
    throw new Error(
        `Node test shard command line exceeds ${NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT} characters `
        + `(estimated ${estimatedArgChars}, files ${selectedTestFiles.length}).`
    );
}

export function resolveCommandLineSafeShardCount(
    repoRoot: string,
    selectedTestFiles: string[],
    optionArgs: string[]
): number {
    if (selectedTestFiles.length <= 1) {
        return 1;
    }
    const estimatedArgChars = estimateNodeTestArgChars(repoRoot, optionArgs, selectedTestFiles);
    if (estimatedArgChars <= NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT) {
        return 1;
    }
    return Math.max(2, Math.min(
        selectedTestFiles.length,
        Math.ceil(estimatedArgChars / NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT)
    ));
}

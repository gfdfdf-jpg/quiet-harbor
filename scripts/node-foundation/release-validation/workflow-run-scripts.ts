import { stripYamlQuotes } from './workflow-blocks';

export function workflowJobHasRunStep(block: string | null, command: string): boolean {
    if (block === null) {
        return false;
    }
    const runScripts = extractWorkflowRunScripts(block);
    return runScripts.some((script) => scriptHasExecutableCommand(script, command));
}

export function workflowJobHasExactRunLine(block: string | null, command: string): boolean {
    if (block === null) {
        return false;
    }
    return extractWorkflowRunScripts(block)
        .some((script) => extractExecutableScriptLines(script).some((line) => line === command));
}

export function workflowRunScriptsIncludeAll(runScripts: readonly string[], requiredMarkers: readonly string[]): boolean {
    return runScripts.some((script) => {
        const executableLines = extractExecutableScriptLines(script);
        return requiredMarkers.every((marker) => executableLines.some((line) => executableLineContainsMarker(line, marker)));
    });
}

export function workflowRunScriptsIncludeExecutableMarkers(
    runScripts: readonly string[],
    requiredMarkers: readonly string[]
): boolean {
    return runScripts.some((script) => {
        const executableLines = extractExecutableScriptLines(script);
        return scriptPreservesFailureExit(executableLines)
            && requiredMarkers.every((marker) => executableLines.some((line) => executableLineContainsMarker(line, marker)));
    });
}

export function workflowRunScriptsIncludeExecutableMarkersInOrder(
    runScripts: readonly string[],
    requiredMarkers: readonly string[]
): boolean {
    return runScripts.some((script) => {
        const executableLines = extractExecutableScriptLines(script);
        if (!scriptPreservesFailureExit(executableLines)) return false;
        let nextLine = 0;
        return requiredMarkers.every((marker) => {
            const index = executableLines.findIndex((line, lineIndex) =>
                lineIndex >= nextLine && executableLineContainsMarker(line, marker));
            if (index < 0) return false;
            nextLine = index + 1;
            return true;
        });
    });
}

function scriptPreservesFailureExit(lines: readonly string[]): boolean {
    return lines[0] === 'set -euo pipefail'
        && lines.every((line) => !/(?:\|\||;|\bset\s+\+e\b|\bset\s+\+o\s+errexit\b)/u.test(line));
}

function executableLineContainsMarker(line: string, marker: string): boolean {
    return !isShellTextOnlyCommand(line)
        && extractHereDocTerminator(line) === null
        && line.includes(marker);
}

function isShellTextOnlyCommand(line: string): boolean {
    const withoutLeadingAssignments = line.replace(
        /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*/u,
        ''
    );
    return /^(?:echo|printf)\b/u.test(withoutLeadingAssignments);
}

function scriptHasExecutableCommand(script: string, command: string): boolean {
    return extractExecutableScriptLines(script)
        .some((line) => line === command || line.startsWith(`${command} `));
}

function extractExecutableScriptLines(script: string): string[] {
    let hereDocTerminator: string | null = null;
    const executableLines: string[] = [];

    for (const line of script.split(/\r?\n/u)) {
        const trimmedLine = line.trim();
        if (hereDocTerminator !== null) {
            if (trimmedLine === hereDocTerminator) {
                hereDocTerminator = null;
            }
            continue;
        }
        if (!trimmedLine || trimmedLine.startsWith('#')) {
            continue;
        }
        executableLines.push(trimmedLine);
        hereDocTerminator = extractHereDocTerminator(trimmedLine);
    }

    return executableLines;
}

function extractHereDocTerminator(line: string): string | null {
    const match = /(?:^|\s)<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_.-]*))/u.exec(line);
    return match ? match[1] || match[2] || match[3] : null;
}

export function extractWorkflowRunScripts(block: string): string[] {
    const scripts: string[] = [];
    const lines = block.split(/\r?\n/u);

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const inlineRun = /^(\s*)-\s+run:\s*(.+?)\s*$/u.exec(line)
            || /^(\s*)run:\s*(.+?)\s*$/u.exec(line);
        if (!inlineRun) {
            continue;
        }

        const runIndent = inlineRun[1].length;
        const runValue = inlineRun[2].trim();
        if (!/^[|>][+-]?$/u.test(runValue)) {
            scripts.push(stripYamlQuotes(runValue));
            continue;
        }

        const scriptLines: string[] = [];
        for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex += 1) {
            const nextLine = lines[nextIndex];
            if (nextLine.trim() && nextLine.match(/^\s*/u)![0].length <= runIndent) {
                break;
            }
            scriptLines.push(nextLine.trim());
            index = nextIndex;
        }
        scripts.push(scriptLines.join('\n'));
    }

    return scripts;
}

import * as crypto from 'node:crypto';

import { escapeRegExp } from './shared';

export function getWorkflowJobBlockUnderJobs(workflowText: string, jobId: string): string | null {
    const lines = workflowText.split(/\r?\n/u);
    const jobsStart = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
    if (jobsStart === -1) {
        return null;
    }

    let jobsEnd = lines.length;
    for (let index = jobsStart + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.trim() || /^\s*#/u.test(line)) {
            continue;
        }
        if (line.match(/^\s*/u)![0].length === 0) {
            jobsEnd = index;
            break;
        }
    }

    const directJobPattern = /^\s+([A-Za-z0-9_-]+):\s*$/u;
    const directJobLines = lines
        .slice(jobsStart + 1, jobsEnd)
        .map((line, relativeIndex) => ({ line, index: jobsStart + 1 + relativeIndex }))
        .filter(({ line }) => directJobPattern.test(line));
    if (directJobLines.length === 0) {
        return null;
    }
    const jobIndent = Math.min(...directJobLines.map(({ line }) => line.match(/^\s*/u)![0].length));
    const jobPattern = new RegExp(`^\\s{${jobIndent}}${escapeRegExp(jobId)}:\\s*$`, 'u');
    const jobStart = directJobLines.find(({ line }) => jobPattern.test(line))?.index ?? -1;
    if (jobStart === -1) {
        return null;
    }

    let jobEnd = jobsEnd;
    for (let index = jobStart + 1; index < jobsEnd; index += 1) {
        const line = lines[index];
        if (!line.trim() || /^\s*#/u.test(line)) {
            continue;
        }
        if (line.match(/^\s*/u)![0].length <= jobIndent) {
            jobEnd = index;
            break;
        }
    }
    return lines.slice(jobStart, jobEnd).join('\n');
}

export function getWorkflowNamedStepBlock(workflowText: string, stepName: string): string | null {
    const lines = workflowText.split(/\r?\n/u);
    const stepStart = lines.findIndex((line) => {
        const match = /^(\s*)-\s+name:\s*(.+?)\s*$/u.exec(line);
        return match !== null && stripYamlQuotes(match[2].trim()) === stepName;
    });
    if (stepStart === -1) {
        return null;
    }

    const stepIndent = lines[stepStart].match(/^\s*/u)![0].length;
    let stepEnd = lines.length;
    for (let index = stepStart + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.trim()) {
            continue;
        }
        const lineIndent = line.match(/^\s*/u)![0].length;
        if (lineIndent < stepIndent || (lineIndent === stepIndent && /^\s*-\s+/u.test(line))) {
            stepEnd = index;
            break;
        }
    }
    return lines.slice(stepStart, stepEnd).join('\n');
}

export function workflowBlockContractSha256(block: string | null): string | null {
    if (block === null) {
        return null;
    }
    const normalized = block.split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'))
        .join('\n');
    return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function workflowSourceContractSha256(workflow: string): string {
    // GitHub expands expressions before the shell parses a run scalar. A # line
    // in scalar data can therefore execute commands and must remain hash-bound.
    return crypto.createHash('sha256').update(workflow.replace(/\r\n/gu, '\n')).digest('hex');
}

export function workflowStructuralBlockContractSha256(block: string | null): string | null {
    if (block === null) {
        return null;
    }
    const contractLines = block.split(/\r?\n/u)
        .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
    const baseIndent = contractLines[0]?.match(/^\s*/u)?.[0].length ?? 0;
    const normalized = contractLines
        .map((line) => line.slice(baseIndent).trimEnd())
        .join('\n');
    return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function getYamlDirectChildBlock(block: string | null, key: string): string | null {
    if (block === null) {
        return null;
    }
    const lines = block.split(/\r?\n/u);
    const parentLineIndex = lines.findIndex((line) => line.trim() !== '');
    if (parentLineIndex === -1) {
        return null;
    }
    const parentIndent = lines[parentLineIndex].match(/^\s*/u)![0].length;
    const childIndent = lines.slice(parentLineIndex + 1)
        .map((line) => ({ line, indent: line.match(/^\s*/u)![0].length }))
        .find(({ line, indent }) => line.trim() !== '' && indent > parentIndent)?.indent;
    if (childIndent === undefined) {
        return null;
    }

    const keyPattern = new RegExp(`^\\s{${childIndent}}${key}:\\s*(?:[|>][+-]?)?\\s*$`, 'u');
    const keyIndex = lines.findIndex((line, index) => index > parentLineIndex && keyPattern.test(line));
    if (keyIndex === -1) {
        return null;
    }

    let endIndex = lines.length;
    for (let index = keyIndex + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (line.trim() && line.match(/^\s*/u)![0].length <= childIndent) {
            endIndex = index;
            break;
        }
    }
    return lines.slice(keyIndex, endIndex).join('\n');
}

export function workflowHasUseStep(workflowText: string, actionReference: string): boolean {
    for (const line of workflowText.split(/\r?\n/u)) {
        const match = /^\s*(?:-\s*)?uses:\s*(.+?)\s*$/u.exec(line);
        if (!match) {
            continue;
        }
        if (stripYamlQuotes(match[1].trim()) === actionReference) {
            return true;
        }
    }
    return false;
}

export function getYamlKeyBlock(block: string | null, key: string): string | null {
    if (block === null) {
        return null;
    }
    const lines = block.split(/\r?\n/u);
    const keyPattern = new RegExp(`^(\\s*)${key}:\\s*(?:[|>][+-]?)?\\s*$`, 'u');
    const keyIndex = lines.findIndex((line) => keyPattern.test(line));
    if (keyIndex === -1) {
        return null;
    }
    const keyIndent = keyPattern.exec(lines[keyIndex])![1].length;
    let endIndex = lines.length;
    for (let index = keyIndex + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (line.trim() && line.match(/^\s*/u)![0].length <= keyIndent) {
            endIndex = index;
            break;
        }
    }
    return lines.slice(keyIndex, endIndex).join('\n');
}

export function getWorkflowUseStepBlock(workflowText: string, actionReference: string): string | null {
    const lines = workflowText.split(/\r?\n/u);

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const usesMatch = /^(\s*)(?:-\s*)?uses:\s*(.+?)\s*$/u.exec(line);
        if (!usesMatch || stripYamlQuotes(usesMatch[2].trim()) !== actionReference) {
            continue;
        }

        const usesIndent = usesMatch[1].length;
        const inlineStepMatch = /^(\s*)-\s+uses:/u.exec(line);
        let stepStart = inlineStepMatch ? index : -1;
        let stepIndent = inlineStepMatch ? inlineStepMatch[1].length : -1;
        for (let previousIndex = index - 1; stepStart === -1 && previousIndex >= 0; previousIndex -= 1) {
            const previousLine = lines[previousIndex];
            const previousStep = /^(\s*)-\s+/u.exec(previousLine);
            if (previousStep && previousStep[1].length < usesIndent) {
                stepStart = previousIndex;
                stepIndent = previousStep[1].length;
            }
        }
        if (stepStart === -1) {
            return null;
        }

        let stepEnd = lines.length;
        for (let nextIndex = stepStart + 1; nextIndex < lines.length; nextIndex += 1) {
            const nextLine = lines[nextIndex];
            if (nextLine.trim() && nextLine.match(/^\s*/u)![0].length <= stepIndent) {
                stepEnd = nextIndex;
                break;
            }
        }
        return lines.slice(stepStart, stepEnd).join('\n');
    }

    return null;
}

export function blockHasNonCommentLine(block: string | null, expectedLine: string): boolean {
    return (block || '').split(/\r?\n/u)
        .some((line) => {
            const trimmed = line.trim();
            return trimmed !== '' && !trimmed.startsWith('#') && trimmed === expectedLine;
        });
}

export function yamlBlockHasScalarValue(block: string | null, key: string, allowedValues: readonly string[]): boolean {
    if (block === null) {
        return false;
    }
    const keyPattern = new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'u');
    return block.split(/\r?\n/u).some((line) => {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            return false;
        }
        const match = keyPattern.exec(trimmed);
        return match !== null && allowedValues.includes(stripYamlQuotes(match[1].trim()));
    });
}

export function stripYamlQuotes(value: string): string {
    return value.replace(/^['"]|['"]$/gu, '');
}

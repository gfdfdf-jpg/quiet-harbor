import { stripVTControlCharacters } from 'node:util';

// Only explicit empty-run summaries disqualify a replacement. Silent runners are inconclusive.
export function reportsZeroTests(lines: readonly string[]): boolean {
    return lines.some(line => /^(?:[#ℹ]\s*)?(?:tests?(?: run)?[:\s]+0|0 tests?(?: (?:run|executed|found))?|no tests (?:found|executed|ran))[.!]?$/iu.test(line.trim()));
}

export function compactGreenSummary(outputLines: string[], maxLines: number): string[] {
    if (outputLines.length === 0) {
        return ['Task tests passed (no output).'];
    }

    const summaryLines: string[] = [];
    // Playwright's line reporter can follow a unit runner with its own summary.
    const browserSummary = extractMetricLine(outputLines, /^\d+ passed \([\d.]+(?:ms|s|m|h)\)$/iu, true);
    const nodeTestPass = extractMetricLine(outputLines, /^[#ℹ]\s*(pass|tests)\s+\d+/iu, true);
    if (nodeTestPass) {
        summaryLines.push(nodeTestPass);
        const nodeTestFail = extractMetricLine(outputLines, /^[#ℹ]\s*fail\s+\d+/iu, true);
        if (nodeTestFail) summaryLines.push(nodeTestFail);
        appendSummaryLine(summaryLines, browserSummary, maxLines);
        const nodeTestDuration = extractMetricLine(outputLines, /^[#ℹ]\s*duration_ms\s/iu, true);
        if (nodeTestDuration) summaryLines.push(nodeTestDuration);
        appendNodeFoundationTelemetryLines(summaryLines, outputLines, maxLines);
        return summaryLines.slice(0, maxLines);
    }

    const totalTests = extractMetricLine(outputLines, /tests?\s+(\d+)\s+(passed|pass)/i)
        || extractMetricLine(outputLines, /(\d+)\s+passing/i)
        || browserSummary || extractTailSummary(outputLines);
    if (totalTests) {
        summaryLines.push(totalTests);
    }

    appendSummaryLine(summaryLines, browserSummary, maxLines);
    const durationLine = extractMetricLine(outputLines, /duration|time|elapsed|took/i);
    if (durationLine && durationLine !== totalTests) {
        summaryLines.push(durationLine);
    }
    appendNodeFoundationTelemetryLines(summaryLines, outputLines, maxLines);

    if (summaryLines.length === 0) {
        return outputLines.slice(-Math.min(maxLines, outputLines.length));
    }

    return summaryLines.slice(0, maxLines);
}

function appendNodeFoundationTelemetryLines(summaryLines: string[], outputLines: string[], maxLines: number): void {
    const primaryComparison = findPrimaryShardComparisonLine(outputLines);
    if (primaryComparison) {
        const runtimeLine = findPrimaryShardRuntimeLine(outputLines)
            || findNearestPreviousMatchingLine(
                outputLines,
                primaryComparison.index,
                /^NODE_FOUNDATION_TEST_SHARD_RUNTIME\s+/i
            );
        appendSummaryLine(summaryLines, runtimeLine, maxLines);
        appendSummaryLine(summaryLines, primaryComparison.line, maxLines);
    } else {
        appendLatestMatchingLine(summaryLines, outputLines, /^NODE_FOUNDATION_TEST_SHARD_RUNTIME\s+/i, maxLines);
    }
    appendSlowestKnownTestLines(summaryLines, outputLines, maxLines);
}

function findPrimaryShardComparisonLine(outputLines: string[]): { line: string; index: number; } | null {
    let best: { line: string; index: number; postRun: boolean; knownCount: number; totalCount: number; } | null = null;
    for (let index = 0; index < outputLines.length; index += 1) {
        const line = outputLines[index].trim();
        if (!/^NODE_FOUNDATION_TEST_SHARD_COMPARISON\s+/i.test(line)) {
            continue;
        }
        const telemetryKnown = line.match(/\btelemetry_known=(\d+)\/(\d+)\b/u);
        const knownCount = telemetryKnown && typeof telemetryKnown[1] === 'string'
            ? Number.parseInt(telemetryKnown[1], 10)
            : 0;
        const totalCount = telemetryKnown && typeof telemetryKnown[2] === 'string'
            ? Number.parseInt(telemetryKnown[2], 10)
            : 0;
        const postRun = /\bsource=post_run_telemetry\b/u.test(line);
        if (
            !best
            || (postRun && !best.postRun)
            || (postRun === best.postRun && knownCount > best.knownCount)
            || (postRun === best.postRun && knownCount === best.knownCount && totalCount > best.totalCount)
        ) {
            best = { line, index, postRun, knownCount, totalCount };
        }
    }
    return best ? { line: best.line, index: best.index } : null;
}

function findPrimaryShardRuntimeLine(outputLines: string[]): string | null {
    let best: { line: string; surfaceCount: number; concurrency: number; } | null = null;
    for (const rawLine of outputLines) {
        const line = rawLine.trim();
        if (!/^NODE_FOUNDATION_TEST_SHARD_RUNTIME\s+/i.test(line)) {
            continue;
        }
        const groupedShards = parseMarkerIntegerField(line, 'grouped_shards');
        const isolatedFiles = parseMarkerIntegerField(line, 'isolated_files');
        const serialFiles = parseMarkerIntegerField(line, 'serial_files');
        const concurrency = parseMarkerIntegerField(line, 'concurrency');
        const surfaceCount = groupedShards + isolatedFiles + serialFiles;
        if (
            !best
            || surfaceCount > best.surfaceCount
            || (surfaceCount === best.surfaceCount && concurrency > best.concurrency)
        ) {
            best = { line, surfaceCount, concurrency };
        }
    }
    return best?.line ?? null;
}

function parseMarkerIntegerField(line: string, fieldName: string): number {
    const match = line.match(new RegExp(`\\b${fieldName}=(\\d+)\\b`, 'u'));
    return match && typeof match[1] === 'string' ? Number.parseInt(match[1], 10) : 0;
}

function findNearestPreviousMatchingLine(outputLines: string[], startIndex: number, pattern: RegExp): string | null {
    for (let index = startIndex - 1; index >= 0; index -= 1) {
        const line = outputLines[index].trim();
        if (pattern.test(line)) {
            return line;
        }
    }
    return null;
}

function appendLatestMatchingLine(
    summaryLines: string[],
    outputLines: string[],
    pattern: RegExp,
    maxLines: number
): void {
    if (summaryLines.length >= maxLines) {
        return;
    }
    const matchedLine = extractMetricLine(outputLines, pattern);
    appendSummaryLine(summaryLines, matchedLine, maxLines);
}

function appendSummaryLine(summaryLines: string[], line: string | null, maxLines: number): void {
    if (line && summaryLines.length < maxLines && !summaryLines.includes(line)) {
        summaryLines.push(line);
    }
}

function appendSlowestKnownTestLines(summaryLines: string[], outputLines: string[], maxLines: number): void {
    const availableSlots = Math.max(0, maxLines - summaryLines.length);
    if (availableSlots === 0) {
        return;
    }
    const slowestLines = outputLines
        .map((line) => line.trim())
        .filter((line) => /^NODE_FOUNDATION_TEST_SLOWEST\s+/i.test(line))
        .slice(0, Math.min(availableSlots, 3));
    summaryLines.push(...slowestLines);
}

function extractMetricLine(lines: string[], pattern: RegExp, stripFormatting = false): string | null {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = stripFormatting ? stripVTControlCharacters(lines[index]).trim() : lines[index];
        if (pattern.test(line)) {
            return line.trim();
        }
    }
    return null;
}

function extractTailSummary(lines: string[]): string | null {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const stripped = lines[index].trim();
        if (stripped) {
            return stripped;
        }
    }
    return null;
}

export function compactRedFailureChunks(outputLines: string[], chunkLines: number): string[][] {
    if (outputLines.length === 0) {
        return [['Task tests failed (no output captured).']];
    }

    const failureIndices: number[] = [];
    for (let index = 0; index < outputLines.length; index += 1) {
        const line = outputLines[index];
        if (/\bfail(ed|ure|ing)?\b/i.test(line) || /\berror\b/i.test(line) || /\bnot ok\b/i.test(line)) {
            failureIndices.push(index);
        }
    }

    if (failureIndices.length === 0) {
        return [outputLines.slice(-chunkLines)];
    }

    const chunks: string[][] = [];
    const contextBefore = Math.max(2, Math.floor(chunkLines * 0.2));
    const contextAfter = chunkLines - contextBefore;
    const usedLines = new Set<number>();

    for (const failIndex of failureIndices) {
        const start = Math.max(0, failIndex - contextBefore);
        const end = Math.min(outputLines.length, failIndex + contextAfter);
        const chunk: string[] = [];

        for (let lineIndex = start; lineIndex < end; lineIndex += 1) {
            if (!usedLines.has(lineIndex)) {
                chunk.push(outputLines[lineIndex]);
                usedLines.add(lineIndex);
            }
        }

        if (chunk.length > 0) {
            chunks.push(chunk);
        }

        if (chunks.length >= 3) {
            break;
        }
    }

    if (chunks.length === 0) {
        chunks.push(outputLines.slice(-chunkLines));
    }

    return chunks;
}

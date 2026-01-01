import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { containsCaseIdentifier } from '../../core/trust-boundary-source-evidence';
import { intermediateSourcePathKey, type IntermediateSelection } from '../../core/intermediate-selected-cases';
import { inspectValidationCommand } from '../../core/validation-command-contract';
import { indexTaskTestSelectors, matchesTestPattern } from '../../core/task-test-selectors';
import { parseValidationTap } from '../../core/project-validation-results';
import { readValidationFile } from '../../core/project-validation-identity';
import { MAX_RETAINED_VALIDATION_OUTPUT_BYTES } from '../../core/validation-report-evidence';

function nodePatterns(executable: string, argv: readonly string[]) {
    if (!/(?:^|[\\/])node(?:\.exe)?$/iu.test(executable) || !argv.includes('--test')) return null;
    const include: string[] = [], skip: string[] = [];
    for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
        const match = /^--test-(name|skip)-pattern(?:=(.*))?$/u.exec(argv[i]);
        if (match) (match[1] === 'name' ? include : skip).push(match[2] ?? argv[++i] ?? '');
    }
    return include.length || skip.length ? { include, skip } : null;
}

// Node's nested TAP and spec reporters print one result per test/suite and a final count.
// Neither identifies the source of a repeated title, so a duplicate cannot prove either case.
function nodeResults(output: string): Set<string> {
    const text = stripVTControlCharacters(output);
    const tap = text.startsWith('TAP version ');
    if (tap && !/^\s+(?:not )?ok \d+ - /mu.test(text)) {
        return new Set(parseValidationTap(text).filter(item => item.outcome === 'passed').map(item => item.id));
    }
    const totals = /^(?:#|ℹ) tests (\d+)\r?\n(?:#|ℹ) suites (\d+)\r?$/mu.exec(text);
    const passed = new Set<string>(), seen = new Set<string>();
    let count = 0;
    for (const line of text.split(/\r?\n/u)) {
        const row = tap ? /^ *(ok|not ok) \d+ - (.+?)(?: # (?:SKIP|TODO)\b.*)?$/u.exec(line)
            : /^ *([✔﹣✖]) (.+?) \([\d.]+ms\)(?: # (?:SKIP|TODO)\b.*)?$/u.exec(line);
        if (!row) continue;
        count++;
        const title = row[2];
        if (!seen.has(title) && (row[1] === 'ok' || row[1] === '✔') && !/ # (?:SKIP|TODO)\b/u.test(line)) passed.add(title);
        else passed.delete(title);
        seen.add(title);
    }
    return totals && count === Number(totals[1]) + Number(totals[2]) ? passed : new Set<string>();
}

/** A filtered run can name the right source and still skip a case. Only trust retained results. */
export function filteredNodeTitles(repoRoot: string, run: Record<string, unknown>) {
    if (typeof run.command !== 'string' || !/--test-(?:name|skip)-pattern/u.test(run.command)) return undefined;
    const invocation = inspectValidationCommand(run.command, 'validation').descriptor?.invocations[0];
    if (!invocation || !nodePatterns(invocation.executable, invocation.argv)) return undefined;
    try {
        const relative = path.relative(repoRoot, path.resolve(repoRoot, String(run.output_artifact_path))).replace(/\\/gu, '/');
        const output = readValidationFile(repoRoot, relative, MAX_RETAINED_VALIDATION_OUTPUT_BYTES);
        if (output.identity.sha256 !== run.output_artifact_sha256) return new Set<string>();
        let text = output.bytes.toString('utf8');
        if (run.output_encoding === 'base64-streams') text = Buffer.from(JSON.parse(text).stdout_base64, 'base64').toString('utf8');
        return nodeResults(text);
    } catch { return new Set<string>(); }
}

// Hints can search older attempts, but an older claim must not resurrect a filter known to miss the case.
export function latestFilterResults(repoRoot: string, events: readonly { event_type: string; details?: Record<string, unknown> }[]) {
    const runs = new Map<string, Record<string, unknown>>();
    const results = new Map<string, ReadonlySet<string> | undefined>();
    for (const { event_type: type, details } of events) {
        if (type === 'INTERMEDIATE_COMMAND_RUN' && details?.exit_code === 0 && typeof details.command === 'string'
            && /--test-(?:name|skip)-pattern/u.test(details.command)) runs.set(details.command, details);
    }
    return (command: string) => {
        const run = runs.get(command);
        if (run && !results.has(command)) results.set(command, filteredNodeTitles(repoRoot, run));
        return results.get(command);
    };
}

// For command hints without a successful run, never evaluate arbitrary user regexes.
function matchesNodeTitle(pattern: string, title: string): boolean | undefined {
    const literal = pattern.replace(/^\^|\$$/gu, '');
    if (/[.*+?^${}()|[\]\\]/u.test(literal)) return undefined;
    if (pattern.startsWith('^')) return pattern.endsWith('$') ? title === literal : title.startsWith(literal);
    return pattern.endsWith('$') ? title.endsWith(literal) : title.includes(literal);
}

/**
 * A command that names other known cases of the same source, but not this one, ran a filter. Without an explicit claim
 * its success says nothing about this case. A Node name filter can select a substring of a longer title.
 * A filter attached to a suite (`Suite#case`) speaks only for that suite, also when it names a case nobody cited.
 */
export function omitsNamedCase(selection: IntermediateSelection, command: unknown, source: string, caseId: string,
    knownCases: readonly { source: string; case_id: string }[], observedTitles?: ReadonlySet<string>): boolean {
    const file = intermediateSourcePathKey(source);
    if (observedTitles) return !observedTitles.has(caseId) || knownCases.some(other => other.case_id === caseId
        && intermediateSourcePathKey(other.source) !== file
        && selection.sources.some(item => intermediateSourcePathKey(item.path) === intermediateSourcePathKey(other.source)));
    if (typeof command !== 'string' || selection.cases.some(item => intermediateSourcePathKey(item.source) === file)) return false;
    const invocation = inspectValidationCommand(command, 'validation').descriptor?.invocations[0];
    const argv = invocation?.argv ?? [];
    const patterns = invocation && nodePatterns(invocation.executable, argv);
    if (patterns) return (patterns.include.length > 0 && !patterns.include.some(value => matchesNodeTitle(value, caseId)))
        || patterns.skip.some(value => matchesNodeTitle(value, caseId) !== false);
    // A case id that also appears in the path (for example its class) names the file rather than one case.
    if (containsCaseIdentifier(source, caseId)) return false;
    const filters = invocation ? indexTaskTestSelectors([invocation.executable, ...argv]).caseFilters(source, caseId) : [];
    const args = [...filters];
    // Once this suite has its own filter, an argument attached to another suite says nothing about it.
    const foreign = filters.some(filter => filter.startsWith('.')) ? /^/u : /#|::/u;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const exclude = /^--(?:[\w-]+-)?(?:skip|exclude|deselect)(?:-pattern)?(?:=(.*))?$/u.exec(arg);
        const value = exclude ? exclude[1] ?? argv[++i] ?? '' : arg;
        if (selection.sources.some(item => value.replace(/\\/gu, '/').endsWith(item.path))) continue;
        // A terminal regex anchor is not the '$' of an identifier.
        const literal = value.replace(/(\^.*)\$$/u, '$1').replace(/\\(?=[^\p{L}\p{N}])/gu, '');
        if (exclude || /^not\s+/iu.test(literal)) {
            if (containsCaseIdentifier(literal, caseId)) return true;
        } else if (!filters.length || !foreign.test(literal)) {
            args.push(literal);
        }
    }
    const dotnet = /\.(?:cs|fs|vb)$/iu.test(source);
    const fold = (value: string) => dotnet ? value.toLowerCase() : value;
    // Swift filters and the .NET contains operator also select longer names; other literal filters are exact.
    const contains = (filter: string) => filter.startsWith('/') || dotnet && command.includes('~');
    if (filters.some(filter => !filter || contains(filter) && fold(caseId).includes(fold(filter.slice(1)))
        || filter.includes('*') && filter.slice(1).split('+').some(term => matchesTestPattern(term, caseId)))) return false;
    const siblings = knownCases.flatMap(item => intermediateSourcePathKey(item.source) === file
        && !containsCaseIdentifier(source, item.case_id) && item.case_id !== caseId
        && (!containsCaseIdentifier(caseId, item.case_id) || argv.some(arg => arg.endsWith('^' + item.case_id + '$')))
        ? [item.case_id] : []);
    if (!siblings.some(name => args.some(arg => containsCaseIdentifier(arg, name)))) {
        // Only a plain name compares with a filter. `file::name` can be a container of this case, except a pytest function.
        return filters.length > 0 && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(caseId) && filters.every(filter =>
            (!filter.startsWith('::') || /^(?:::\w+)*::test_\w*(?:\[|$)/u.test(filter)) && !/[?|^]/u.test(filter)
            && !containsCaseIdentifier(fold(filter), fold(caseId)));
    }
    // "adds twice" does not name the shorter case "adds".
    const longer = siblings.filter(name => name.includes(caseId)).sort((left, right) => right.length - left.length);
    return !args.some(arg => containsCaseIdentifier(longer.reduce((rest, name) => rest.replaceAll(name, ' '), arg), caseId));
}

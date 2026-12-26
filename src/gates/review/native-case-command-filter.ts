import { containsCaseIdentifier } from '../../core/trust-boundary-source-evidence';
import { intermediateSourcePathKey, type IntermediateSelection } from '../../core/intermediate-selected-cases';
import { inspectValidationCommand } from '../../core/validation-command-contract';
import { indexTaskTestSelectors, matchesTestPattern } from '../../core/task-test-selectors';

/**
 * A command that names other known cases of the same source, but not this one, ran a filter. Without an explicit claim
 * its success says nothing about this case. A command that names no case still counts for its whole file.
 * A filter attached to a suite (`Suite#case`) speaks only for that suite, also when it names a case nobody cited.
 */
export function omitsNamedCase(selection: IntermediateSelection, command: unknown, source: string, caseId: string,
    knownCases: readonly { source: string; case_id: string }[]): boolean {
    const file = intermediateSourcePathKey(source);
    // A case id that also appears in the path (for example its class) names the file rather than one case.
    if (typeof command !== 'string' || containsCaseIdentifier(source, caseId)
        || selection.cases.some(item => intermediateSourcePathKey(item.source) === file)) return false;
    const invocation = inspectValidationCommand(command, 'validation').descriptor?.invocations[0];
    const argv = invocation?.argv ?? [];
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

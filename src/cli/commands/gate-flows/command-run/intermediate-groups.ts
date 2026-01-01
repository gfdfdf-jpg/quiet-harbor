import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureIntermediateSelection, intermediateSourcePathKey } from '../../../../core/intermediate-selected-cases';
import { MAX_BOUNDARY_SOURCE_REFERENCES } from '../../../../core/trust-boundary-source-evidence';
import { isPlainRecord } from '../../../../core/records';
import { inspectValidationCommand } from '../../../../core/validation-command-contract';
import { parseValidationReportArguments } from '../../../../core/validation-report-contract';
import { EXIT_GATE_FAILURE, EXIT_SUCCESS } from '../../../exit-codes';
import type { RunIntermediateCommandOptions, runIntermediateCommandCommand } from './command-run-flow';

// Only explicit project roots can establish independence. Recipes share their existing task lock.
function stackRoot(repo: string, executable: string, argv: readonly string[], files: string[]): string | null {
    const runner = path.basename(executable).toLowerCase().replace(/\.(cmd|bat|exe)$/u, '');
    const maven = /^(mvn|mvnw)$/u.test(runner);
    const flags = maven ? ['-f', '--file'] : /^(gradle|gradlew)$/u.test(runner) ? ['-p', '--project-dir']
        : runner === 'npm' ? ['--prefix', '-C'] : [];
    if (argv.includes('--')) return null;
    const index = argv.findIndex(token => flags.includes(token));
    if (index < 0 || !argv[index + 1] || argv.some((token, i) => i !== index && flags.some(flag =>
        token === flag || token.startsWith(flag + '=')))) return null;
    const project = path.resolve(repo, argv[index + 1]);
    const root = maven && !fs.statSync(project, { throwIfNoEntry: false })?.isDirectory() ? path.dirname(project) : project;
    if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() || intermediateSourcePathKey(fs.realpathSync(root)) !== intermediateSourcePathKey(root)
        || !root.startsWith(repo + path.sep) || !files.every(file =>
            (path.resolve(repo, file) + path.sep).startsWith(root + path.sep)))
        return null;
    return intermediateSourcePathKey(root + path.sep);
}

export async function runIntermediateGroups(options: RunIntermediateCommandOptions, run: typeof runIntermediateCommandCommand) {
    const { groups, ...common } = options;
    if (!Array.isArray(groups) || !groups.length || groups.length > MAX_BOUNDARY_SOURCE_REFERENCES || options.expectFailure
        || [options.command, options.commandSource, options.selectedCases, options.recipeId, options.reportFiles,
            options.artifactPath, options.outputPath].some(value => value !== undefined))
        throw new Error('Use 1–' + MAX_BOUNDARY_SOURCE_REFERENCES + ' --group values without single-command arguments or --expect-failure.');
    const repo = path.resolve(String(options.repoRoot ?? process.cwd()));
    const seen = new Set<string>();
    function unique(key: string) {
        if (seen.has(key)) throw new Error('Repeated intermediate recipe or case: ' + key);
        seen.add(key);
    }
    function prepare(raw: unknown) {
        const group: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!isPlainRecord(group)) throw new Error('Each --group must be a JSON object.');
        if (typeof group.recipe_id === 'string' && group.recipe_id.trim() && Object.keys(group).length === 1) {
            unique('recipe:' + group.recipe_id);
            return { root: null, label: group.recipe_id, args: { ...common, recipeId: group.recipe_id } };
        }
        const source = group.command_source ?? 'targeted-test';
        if (Object.keys(group).some(key => !['command', 'command_source', 'selected_cases', 'report_files'].includes(key))
            || typeof group.command !== 'string' || !Array.isArray(group.selected_cases) || !group.selected_cases.length
            || (source !== 'targeted-test' && source !== 'node-test') || !common.preflightPath)
            throw new Error('Each group requires a focused command, selected_cases and --preflight-path.');
        const admission = inspectValidationCommand(group.command, 'test');
        if (!admission.supported || admission.descriptor?.invocations.length !== 1)
            throw new Error('Each group requires one literal test command.');
        const selection = captureIntermediateSelection(repo, admission.descriptor, group.selected_cases);
        if (!selection.cases.length) {
            for (const file of group.selected_cases) unique('file:' + intermediateSourcePathKey(path.resolve(repo, String(file))));
        }
        for (const claim of selection.cases) unique(JSON.stringify([intermediateSourcePathKey(claim.source), claim.case_id]));
        const reports = parseValidationReportArguments(group.report_files);
        const { executable, argv } = admission.descriptor.invocations[0];
        const files = [...selection.sources, ...reports].map(file => file.path);
        files.push(...(selection.scope_operands ?? []), ...(selection.unobserved_operands ?? []));
        return { root: stackRoot(repo, executable, argv, files), label: group.command,
            args: { ...common, command: group.command, commandSource: source,
                selectedCases: group.selected_cases, reportFiles: reports } };
    }
    const jobs = groups.map((raw: unknown, index) => {
        try { return prepare(raw); }
        catch (error) { throw new Error('Group ' + (index + 1) + ': ' + String(error)); }
    });
    if (jobs.some(job => 'recipeId' in job.args) && jobs.some(job => 'command' in job.args))
        throw new Error('Recipe groups cannot be mixed with native commands.');
    // Reports participate in root containment above, so shared report paths always serialize.
    const independent = jobs.length <= 32 && jobs.every(({ root }, i) => root && jobs.every((other, j) =>
        i === j || other.root && !root.startsWith(other.root)));
    async function execute(job: typeof jobs[number], index: number) {
        const label = 'Group ' + (index + 1) + ' (' + job.label + ')';
        try {
            const result = await run(job.args);
            return { ...result, outputLines: [label + (result.exitCode === EXIT_SUCCESS ? ' passed' : ' failed'), ...result.outputLines] };
        } catch (error) {
            return { exitCode: EXIT_GATE_FAILURE, outputLines: [label + ' failed: ' + String(error)] };
        }
    }
    const results = [];
    if (independent) results.push(...await Promise.all(jobs.map(execute)));
    else for (const [index, job] of jobs.entries()) results.push(await execute(job, index));
    return { exitCode: results.every(result => result.exitCode === EXIT_SUCCESS) ? EXIT_SUCCESS : EXIT_GATE_FAILURE,
        outputLines: results.flatMap(result => result.outputLines) };
}

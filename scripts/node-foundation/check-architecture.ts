/** Advisory diagnostics for this checkout only. Never run as an installed workspace gate. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import {
    classifyLayer, DEPENDENCY_LAYER_POLICY, exportDeclarationKind, importDeclarationKind
} from './dependency-boundaries';

const limits = { file: 500, test: 1000, function: 80, class: 300, nesting: 4, dependencies: 20, cycle: 0, boundary: 0 };
type Rule = keyof typeof limits;
interface Measure {
    file: string;
    line: number;
    rule: Rule;
    symbol: string;
    value: number;
}
interface ModuleStats {
    measures: Measure[];
    imports: { specifier: string; line: number; typeOnly: boolean }[];
}

function controlBlock(node: ts.Node): boolean {
    if (ts.isIfStatement(node)) return !(ts.isIfStatement(node.parent) && node.parent.elseStatement === node);
    return ts.isIterationStatement(node, false) || ts.isSwitchStatement(node) || ts.isTryStatement(node);
}

export function measureModule(file: string, text: string): ModuleStats {
    const test = file.startsWith('tests/');
    const lines = text.split(/\r\n?|\n/u).length - Number(!text || /[\r\n]$/u.test(text));
    const measures: Measure[] = [{ file, line: 1, rule: test ? 'test' : 'file', symbol: '', value: lines }];
    const imports: ModuleStats['imports'] = [];
    // Test suites use nested callbacks for organization. Only measure their file length.
    if (test) return { measures, imports };
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const line = (position: number) => source.getLineAndCharacterOfPosition(position).line + 1;
    const counts = new Map<string, number>();
    function visit(node: ts.Node, owner = '', depth = 0, nesting?: Measure): void {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
                const kind = ts.isImportDeclaration(node) ? importDeclarationKind(node) : exportDeclarationKind(node);
                imports.push({ specifier: node.moduleSpecifier.text, line: line(node.getStart()), typeOnly: kind === 'type-only' });
            }
            return;
        }
        const isClass = ts.isClassLike(node);
        if (isClass || (ts.isFunctionLike(node) && 'body' in node && node.body)) {
            const parent = node.parent;
            const name = node.name || (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) ? parent.name : null);
            const label = name?.getText(source) || (ts.isConstructorDeclaration(node) ? 'constructor' : '<anonymous>');
            const key = owner ? owner + '.' + label : label;
            const ordinal = (counts.get(key) ?? 0) + 1;
            counts.set(key, ordinal);
            owner = ordinal === 1 ? key : key + '#' + ordinal;
            const start = line(node.getStart());
            measures.push({ file, line: start, rule: isClass ? 'class' : 'function', symbol: owner, value: line(node.end) - start + 1 });
            depth = 0;
            nesting = undefined;
            if (!isClass) {
                nesting = { file, line: start, rule: 'nesting', symbol: owner, value: 0 };
                measures.push(nesting);
            }
        }
        if (nesting && controlBlock(node)) nesting.value = Math.max(nesting.value, ++depth);
        ts.forEachChild(node, child => visit(child, owner, depth, nesting));
    }
    visit(source);
    return { measures, imports };
}

// One warning per strongly connected component, not one for every possible path.
function cycles(graph: Map<string, Set<string>>): Measure[] {
    const reverse = new Map([...graph.keys()].map(file => [file, new Set<string>()]));
    for (const [file, edges] of graph) for (const target of edges) reverse.get(target)!.add(file);
    const seen = new Set<string>();
    function visit(edges: typeof graph, file: string, result: string[]): void {
        if (seen.has(file)) return;
        seen.add(file);
        for (const target of edges.get(file)!) visit(edges, target, result);
        result.push(file);
    }
    const order: string[] = [];
    for (const file of graph.keys()) visit(graph, file, order);
    seen.clear();
    const findings: Measure[] = [];
    for (const file of order.reverse()) {
        const group: string[] = [];
        visit(reverse, file, group);
        if (group.length > 1 || graph.get(file)!.has(file)) {
            group.sort();
            findings.push({ rule: 'cycle', file: group[0], line: 1, symbol: group.join(', '), value: group.length });
        }
    }
    return findings;
}

export function measurements(modules: Map<string, ModuleStats>): Measure[] {
    const graph = new Map<string, Set<string>>();
    const result: Measure[] = [];
    for (const [file, stats] of modules) {
        result.push(...stats.measures);
        const edges = new Set<string>();
        graph.set(file, edges);
        const from = classifyLayer('.', file);
        for (const { specifier, typeOnly, line } of stats.imports) {
            if (!specifier.startsWith('.')) continue;
            const base = path.posix.join(path.posix.dirname(file), specifier).replace(/\.[jt]s$/u, '');
            const target = [base + '.ts', base + '/index.ts'].find(candidate => modules.has(candidate));
            if (!target) continue;
            const to = classifyLayer('.', target);
            if (from && to && !DEPENDENCY_LAYER_POLICY[from][to][typeOnly ? 'typeOnly' : 'runtime']) {
                result.push({ rule: 'boundary', file, line, symbol: target, value: 1 });
            }
            if (!typeOnly) edges.add(target);
        }
        result.push({ rule: 'dependencies', file, line: 1, symbol: '', value: edges.size });
    }
    return result.concat(cycles(graph));
}

function identity(m: Measure): string {
    return JSON.stringify([m.file, m.rule, m.symbol]);
}

export function compare(current: Measure[], previous?: Measure[]) {
    const before = new Map(previous?.map(m => [identity(m), m]));
    const findings = [];
    for (const m of current) {
        const old = before.get(identity(m))?.value ?? 0;
        before.delete(identity(m));
        const limit = limits[m.rule];
        if (Math.max(old, m.value) <= limit || (previous && old === m.value)) continue;
        const status = !previous ? 'over' : old <= limit ? 'new' : m.value <= limit ? 'resolved'
            : m.value > old ? 'worse' : 'improved';
        findings.push({ ...m, limit, status, before: previous ? old : undefined });
    }
    for (const m of before.values()) {
        if (m.value > limits[m.rule]) findings.push({ ...m, value: 0, before: m.value, limit: limits[m.rule], status: 'removed' });
    }
    return findings.sort((a, b) => b.value - b.limit - (a.value - a.limit) || a.file.localeCompare(b.file) || a.line - b.line);
}

export function inspectArchitecture(root: string, changed: boolean) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const roots = ['src', 'scripts/node-foundation', 'tests/node'];
    const paths = (...args: string[]) => git(...args, '-z', '--', ...roots).split('\0')
        .filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'));
    const current = new Map<string, ModuleStats>();
    for (const file of paths('ls-files', '--cached', '--others', '--exclude-standard').sort()) {
        const absolute = path.join(root, file);
        if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) {
            current.set(file, measureModule(file, fs.readFileSync(absolute, 'utf8')));
        }
    }
    let previous: Measure[] | undefined;
    if (changed) {
        // Reuse unchanged syntax measurements, but resolve both graphs independently.
        const head = git('rev-parse', '--verify', 'HEAD').trim();
        const dirty = new Set(paths('diff', '--name-only', '--no-renames', '--no-ext-diff', head));
        const base = new Map<string, ModuleStats>();
        for (const file of paths('ls-tree', '-r', '--name-only', head)) {
            const stable = dirty.has(file) ? undefined : current.get(file);
            base.set(file, stable ?? measureModule(file, git('cat-file', 'blob', head + ':' + file)));
        }
        previous = measurements(base);
    }
    const findings = compare(measurements(current), previous);
    return { mode: changed ? 'changes since HEAD' : 'full', files: current.size, limits, findings };
}

export function formatReport(report: ReturnType<typeof inspectArchitecture>, all: boolean): string {
    const lines = ['Architecture | advisory only | ' + report.mode + ' | ' + report.files + ' files'];
    const counts = new Map<string, number>();
    for (const item of report.findings) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    if (counts.size) lines.push([...counts].map(([status, count]) => status + ': ' + count).join(' | '));
    for (const rule of Object.keys(limits) as Rule[]) {
        const items = report.findings.filter(m => m.rule === rule);
        if (!items.length) continue;
        lines.push(rule + ' (' + items.length + ')');
        for (const m of items.slice(0, all ? items.length : 5)) {
            const delta = m.before === undefined ? '' : m.before + ' -> ';
            const label = !all && rule === 'cycle' ? m.symbol.split(', ').map(f => path.posix.basename(f)).join(', ') : m.symbol;
            const name = !all && label.length > 180 ? label.slice(0, 177) + '...' : label;
            const location = rule === 'cycle' ? name : m.file + ':' + m.line + (name ? ' ' + name : '');
            lines.push('  [' + m.status + '] ' + location + ' ' + delta + m.value + ' (limit ' + m.limit + ')');
        }
        if (!all && items.length > 5) lines.push('  ... ' + (items.length - 5) + ' more (--all)');
    }
    if (!report.findings.length) lines.push('No findings for this comparison.');
    return lines.join('\n');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    for (const arg of args) {
        if (!['--changed', '--json', '--all'].includes(arg)) throw new Error('Unknown argument: ' + arg);
    }
    const report = inspectArchitecture(process.cwd(), args.includes('--changed'));
    console.log(args.includes('--json') ? JSON.stringify(report) : formatReport(report, args.includes('--all')));
}

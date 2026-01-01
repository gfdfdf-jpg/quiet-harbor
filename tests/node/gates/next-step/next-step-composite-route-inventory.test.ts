import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

import type { NextStepResult } from '../../../../src/gates/next-step';
import { selectTaskCompositeAction } from '../../../../src/gates/next-step/next-step-composite-action';

const ROUTE_DIRECTORY = path.resolve('src/gates/next-step');
/** Typed after the route is chosen: by bindReviewerLaunchCommandExecution and by the completed-closeout decision. */
const BOUND_AFTER_SELECTION = new Set(['recordRouting', 'prepareLaunch', 'taskAuditCommand']);

const sources = fs.readdirSync(ROUTE_DIRECTORY).filter(name => name.endsWith('.ts')).sort().map(name =>
    ts.createSourceFile(name, fs.readFileSync(path.join(ROUTE_DIRECTORY, name), 'utf8'), ts.ScriptTarget.ES2022, true));

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
    visit(node);
    ts.forEachChild(node, child => walk(child, visit));
}

function member(node: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
    for (const item of node.properties) {
        if (ts.isPropertyAssignment(item) && item.name.getText() === name) return item.initializer;
        if (ts.isShorthandPropertyAssignment(item) && item.name.text === name) return item.name;
    }
    return undefined;
}

function strings(node: ts.Expression): string[] {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isConditionalExpression(node)) return [...strings(node.whenTrue), ...strings(node.whenFalse)];
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) return strings(node.expression);
    return [];
}

const variables = new Map<string, ts.Expression[]>();
const properties = new Map<string, ts.Expression[]>();
const functions = new Map<string, ts.Node[]>();
const routes: ts.ObjectLiteralExpression[] = [];
const add = <T>(index: Map<string, T[]>, key: string, value: T) => index.set(key, [...index.get(key) ?? [], value]);
for (const source of sources) walk(source, node => {
    if (ts.isVariableDeclaration(node) && node.initializer) add(variables, `${source.fileName}:${node.name.getText()}`, node.initializer);
    if (ts.isPropertyAssignment(node)) add(properties, node.name.getText(), node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name && node.body) add(functions, node.name.text, node.body);
    if (ts.isObjectLiteralExpression(node) && member(node, 'nextGate')) routes.push(node);
});

const TYPING = /\b(?:attach(?:NextStepCommand|ClassifyChange|ReviewContext)Execution|withMechanicalOperation)\(/u;

/** The command builders behind one commands entry that leave it without a descriptor and without a placeholder. */
function untypedBuilders(node: ts.Expression, seen = new Set<string>()): string[] {
    if (ts.isConditionalExpression(node)) {
        // `x.arguments ? attach(...) : command` is typed whenever the arguments are complete.
        return TYPING.test(node.getText()) ? [] : [...untypedBuilders(node.whenTrue, seen), ...untypedBuilders(node.whenFalse, seen)];
    }
    if (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) return untypedBuilders(node.expression, seen);
    if (TYPING.test(node.getText())) return [];
    // The active-review route passes the navigator itself for steps it never selects.
    const report = () => /<[a-z][^<>]*>|, navigatorCommand\)/u.test(node.getText()) ? []
        : [`${node.getSourceFile().fileName}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}`];
    if (ts.isObjectLiteralExpression(node)) return report();
    const name = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text
        : ts.isCallExpression(node) ? (ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText()) : '';
    if (seen.has(name) || BOUND_AFTER_SELECTION.has(name)) return [];
    const nested = new Set([...seen, name]);
    if (ts.isCallExpression(node) && !(ts.isPropertyAccessExpression(node.expression) && node.arguments.length === 0)) {
        if (name === 'buildCommand') return report();
        const bodies = functions.get(name) ?? [];
        return bodies.length && !bodies.some(body => TYPING.test(body.getText())) ? report() : [];
    }
    const file = node.getSourceFile();
    // `command` also names plain command text in other files.
    const values = ts.isIdentifier(node) ? variables.get(`${file.fileName}:${name}`)
        : properties.get(name)?.filter(value => name !== 'command' || value.getSourceFile() === file);
    return (values ?? []).map(value => ts.isArrowFunction(value) && !ts.isBlock(value.body) ? value.body : value).flatMap(value => untypedBuilders(value, nested));
}

function stopOfUntypedCommand(gate: string, command = `garda gate ${gate} --task-id "T-1"`): { stop?: string; reason?: string } {
    return selectTaskCompositeAction({
        status: 'READY', next_gate: gate, title: 'title', reason: 'reason', commands: [{ label: 'Run', command }],
        navigator_command: 'garda next-step "T-1" --repo-root "."'
    } as unknown as NextStepResult, 'advance', null) as { stop?: string; reason?: string };
}

test('every navigator route a composite can run is typed, and every other route stops with a stated reason', () => {
    const gates = new Set<string>();
    const untyped: string[] = [];
    for (const node of routes) {
        const source = node.getSourceFile();
        const routeGates = strings(member(node, 'nextGate')!);
        routeGates.forEach(value => gates.add(value));
        const executable = routeGates.filter(value => stopOfUntypedCommand(value).stop === 'unclassified');
        const status = member(node, 'status');
        // An operator decision and a decomposed parent stop before any command is considered.
        if (!executable.length || member(node, 'decision') || (status && strings(status).includes('DECOMPOSED'))) continue;
        const commands = member(node, 'commands');
        const lists = commands && ts.isConditionalExpression(commands) ? [commands.whenTrue, commands.whenFalse] : commands ? [commands] : [];
        const entries = lists.flatMap(list => ts.isArrayLiteralExpression(list) && list.elements.length === 1 ? [list.elements[0]] : []);
        const found = entries.flatMap(entry => untypedBuilders(entry));
        // A recovery decision carries its command text and typed arguments side by side.
        if (member(node, 'command')) {
            found.push(`${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
        if (found.length) untyped.push(`${executable.join('|')} -> ${[...new Set(found)].join(', ')}`);
    }
    assert.ok(gates.size > 40, `route inventory is too small: ${gates.size}`);
    for (const gate of ['classify-change', 'handshake-diagnostics', 'build-review-context', 'completion-gate']) {
        assert.equal(stopOfUntypedCommand(gate).stop, 'unclassified', `${gate} must always be typed`);
    }
    assert.deepEqual([...new Set(untyped)], []);
});

test('a step a composite never runs stops with a documented reason instead of unclassified', () => {
    for (const gate of ['restart-review-cycle', 'restart-coherent-cycle', 'activate-optional-skill', 'optional-skill-remediation',
        'record-no-op', 'compile-gate', 'quality-checklist', 'run-intermediate-command', 'full-suite-validation']) {
        const action = stopOfUntypedCommand(gate);
        assert.equal(action.stop, 'agent', gate);
        assert.match(action.reason ?? '', new RegExp(`'${gate}' step .*run the printed command yourself`, 'u'));
    }
    const template = stopOfUntypedCommand('classify-change', 'garda gate classify-change --changed-files "<task-test-source>"');
    assert.equal(template.stop, 'agent');
    assert.match(template.reason ?? '', /replace every <placeholder>/u);
    for (const command of ['garda gate restart-coherent-cycle --review-restart-approved yes',
        'garda gate enter-task-mode --orchestrator-work --operator-confirmed "<yes>"', 'garda gate task-reset --reopen --dry-run']) {
        const approval = stopOfUntypedCommand('restart-coherent-cycle', command);
        assert.equal(approval.stop, 'operator', command);
        assert.match(approval.reason ?? '', /explicit approval/u);
    }
});

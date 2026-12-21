import * as path from 'node:path';
import { literalValidationValues } from './validation-command-contract';

type SelectorKind = 'file' | 'java' | 'dotnet' | 'swift' | 'rust' | 'go';

// Each adapter only projects argv into target identities. Execution admission and
// evidence checks are the same for every runner.
const SELECTORS: ReadonlyArray<{
    tools?: RegExp; option?: RegExp;
    target?: { kind: SelectorKind; project: (value: string) => string[] };
}> = [
    { tools: /^mvnw?$/u, option: /^-Dtest$/u, target: { kind: 'java', project: value => value.split(',').map(item => item.split('#')[0]) } },
    { tools: /^gradlew?$/u, option: /^--tests$/u, target: { kind: 'java', project: classAndMethod } },
    { tools: /^dotnet$/u, option: /^--filter$/u, target: { kind: 'dotnet',
        project: value => classAndMethod(value.replace(/^(?:FullyQualifiedName|ClassName)[=~]/u, ''))
            .flatMap(item => /^[\w.]+$/u.test(item) ? [item, item.split('.').at(-1)!] : []) } },
    { tools: /^swift$/u, option: /^--filter$/u, target: { kind: 'swift',
        project: value => { const name = value.split('/')[0]; return [name, name.split('.').at(-1)!]; } } },
    { tools: /^cargo$/u, option: /^--test$/u, target: { kind: 'rust', project: value => [value] } },
    { tools: /^cargo$/u },
    { tools: /^dotnet$/u, option: /^-v$/u },
    { option: /^(?:-k|-t|-run|--run|--testNamePattern|--test-name-pattern|--name|--plain-name|--only|--rootdir|--project|-pl|-C|--verbosity)$/u },
    { tools: /^go$/u, target: { kind: 'go', project: value => /^\.(?:\/[^/]+)*$/u.test(value) ? [value] : [] } },
    { target: { kind: 'file', project: value => [value, value.split(/#|::/u)[0].replace(/(?::\d+)+$/u, '')] } }
];

function classAndMethod(value: string): string[] {
    const parts = value.split('.');
    return parts.length > 1 ? [value, parts.slice(0, -1).join('.')] : [value];
}

const TARGET_TYPES: Readonly<Record<Exclude<SelectorKind, 'file'>, RegExp>> = {
    java: /\.(?:java|kt|groovy|scala)$/iu, dotnet: /\.(?:cs|fs|vb)$/iu,
    swift: /\.swift$/iu, rust: /\.rs$/iu, go: /_test\.go$/iu
};
const NON_TARGET_WORDS = /^(?:test|run|exec|jest|vitest|pytest|rspec)$/u;
const normalize = (value: string) => value.replace(/\\/gu, '/').replace(/^\.\//u, '');
const isSafePath = (value: string) => !!value && !value.split('/').some(part => part === '..' || part === '...');
const isConcrete = (value: string) => isSafePath(value) && !/[?*\[\]{}!|&]/u.test(value);
// A file literal with glob characters (`src/routes/[slug]/page.test.ts`) binds only a target with exactly that path.
const isIndexable = (kind: SelectorKind, value: string) => kind === 'file' ? isSafePath(value) : isConcrete(value);

function targetNames(target: string): string[] {
    const normalized = normalize(target);
    const name = path.posix.basename(normalized), extension = path.posix.extname(name);
    const stem = name.slice(0, name.length - extension.length);
    const parts = normalized.slice(0, normalized.length - extension.length).split('/');
    return [...new Set([normalized, name, stem, ...parts.map((_, index) => parts.slice(index).join('.'))])];
}

export function indexTaskTestSelectors(tokens: readonly string[], hasExecutable = true) {
    const tool = path.posix.basename(normalize(tokens[0] ?? '')).replace(/\.(?:exe|cmd|bat)$/iu, '').toLowerCase();
    const rules = SELECTORS.filter(row => !row.tools || row.tools.test(tool));
    const positional = rules.filter(row => !row.option && (!row.tools || tokens.includes('test')));
    let packageRoot = '.';
    let runFilter: string | undefined;
    const selectors = new Map<string, Array<{ kind: SelectorKind; literal: string }>>();
    const add = (kind: SelectorKind, value: string, literal: string) => {
        const key = normalize(value);
        if (!isIndexable(kind, key)) return;
        const values = selectors.get(key);
        if (values) values.push({ kind, literal });
        else selectors.set(key, [{ kind, literal }]);
    };
    for (let index = hasExecutable ? 1 : 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const equals = token.indexOf('=');
        const option = equals < 0 ? token : token.slice(0, equals);
        const adapter = rules.find(row => row.option?.test(option));
        if (adapter) {
            const value = equals >= 0 ? token.slice(equals + 1) : tokens[++index];
            if (tool === 'go' && option === '-C') {
                packageRoot = normalize(value ?? '');
                if (!isConcrete(packageRoot) || path.win32.isAbsolute(packageRoot)) return { match: () => null };
            }
            if (tool === 'go' && option === '-run') runFilter = value;
            if (value !== undefined && adapter.target && isConcrete(value)) {
                for (const projected of adapter.target.project(normalize(value))) {
                    add(adapter.target.kind, projected, value);
                    if (equals >= 0) add(adapter.target.kind, projected, token);
                }
            }
            continue;
        }
        if (hasExecutable && NON_TARGET_WORDS.test(token) || positional.some(row => !row.target)) continue;
        for (const row of positional) {
            if (!row.target) continue;
            for (const literal of row.tools ? [token] : literalValidationValues([token])) {
                if (!isIndexable(row.target.kind, literal.replace(/\\/gu, '/'))) continue;
                for (const projected of row.target.project(row.tools ? literal.replace(/\\/gu, '/') : literal))
                    add(row.target.kind, row.target.kind === 'go' ? path.posix.join(packageRoot, projected) : projected, literal);
            }
        }
    }
    return {
        match(target: string, declared?: string): string | null {
            const names = targetNames(target);
            const directory = path.posix.dirname(normalize(target));
            for (const name of new Set([...names, directory])) {
                for (const { kind, literal } of selectors.get(name) ?? []) {
                    if (kind !== 'file' && !TARGET_TYPES[kind].test(target)) continue;
                    if (kind === 'file' && !isConcrete(name) && name !== normalize(target)) continue;
                    if (kind === 'go' ? name !== directory : !names.includes(name)) continue;
                    // A filter can refine an exact package match, never supply one by itself.
                    if (kind === 'go' && declared && declared === runFilter) return declared;
                    if (declared === undefined || literalValidationValues([literal]).includes(declared)) return declared ?? literal;
                }
            }
            return null;
        }
    };
}

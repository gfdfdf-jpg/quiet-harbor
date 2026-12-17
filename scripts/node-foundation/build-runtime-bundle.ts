import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

const BUNDLE_NAME = 'garda-runtime.js';
const CACHE_PATH_MODULE = 'bin/garda/node-compile-cache-path.js';
const BUNDLE_ENTRIES = [
    'index.js',
    'cli/main.js',
    'cli/commands/update-runtime-handoff.js',
    'lifecycle/update-availability/update-availability-worker.js',
    // An installed 1.4.3 launcher applies an update with these modules of the new bundle and silently falls back
    // to its own older update code when they are missing.
    'lifecycle/update.js',
    'lifecycle/contract-migrations.js',
    'validators/verify.js',
    'validators/validate-manifest.js'
] as const;
const NATIVE_MODULES = new Set([
    'cli/commands/update-runtime-loader-guard.js',
    'cli/commands/update-runtime-esm-guard.js',
    'core/vendor-typescript.js'
]);

/** Bundle the entire compiled CommonJS runtime, including routes missed by any one run. */
export function buildRuntimeBundle(runtimeRoot: string, compiledFiles: readonly string[]) {
    const modules = compiledFiles.map(file => path.relative(runtimeRoot, file).split(path.sep).join('/'))
        .filter(id => id.endsWith('.json') ? !id.startsWith('reports/ui/lang-packs/')
            : id === CACHE_PATH_MODULE || (!id.startsWith('bin/') && !NATIVE_MODULES.has(id))).sort();
    const source = modules.map(id => {
        const text = fs.readFileSync(path.join(runtimeRoot, id), 'utf8').replace(/\r\n/gu, '\n');
        const body = id.endsWith('.json')
            ? `module.exports = JSON.parse(\n${text.replace(/^\uFEFF/u, '').split('\n')
                .map(line => JSON.stringify(line + '\n')).join(' +\n')}\n);`
            : text.replace(/^#![^\n]*\n/u, '');
        return `${JSON.stringify(id)}: function (exports, require, module, __filename, __dirname) {\n${body}\n}`;
    });
    for (const id of BUNDLE_ENTRIES) {
        if (!modules.includes(id)) throw new Error('Missing runtime bundle entry: ' + id);
    }
    const bundleSource = `module.exports = {\n${source.join(',\n')}\n};\n`;
    fs.writeFileSync(path.join(runtimeRoot, BUNDLE_NAME), bundleSource, 'utf8');
    for (const id of modules) fs.unlinkSync(path.join(runtimeRoot, id));
    for (const id of BUNDLE_ENTRIES) {
        const directory = path.dirname(id);
        const relative = path.posix.relative(directory, '.') || '.';
        const runtime = relative.startsWith('.') ? relative : './' + relative;
        fs.writeFileSync(path.join(runtimeRoot, id), [
            "'use strict';",
            `require('${runtime}/bin/garda/compile-cache.js');`,
            `module.exports = require('${runtime}/bin/garda/derivation-source-receipts.js')`,
            `    .loadRuntimeBundle(require('node:path').resolve(__dirname, '${runtime}'), ${JSON.stringify(id)}, module);`,
            ''
        ].join('\n'), 'utf8');
    }
    return { file: 'src/' + BUNDLE_NAME, sha256: createHash('sha256').update(bundleSource).digest('hex'), modules };
}

// Load before application modules. This fixed bootstrap accepts no trust callback.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import Module, { isBuiltin } from 'node:module';
import * as path from 'node:path';
import { Script } from 'node:vm';
import { spawnSync } from 'node:child_process';

export const BUNDLE_SOURCE_NAME = 'garda-runtime.js';
const PUBLICATION_MANIFEST_NAME = 'publish-runtime-manifest.json';
type SourceReceipt = Readonly<{ file: string; sha256: string }>;
type RuntimeRequire = NodeJS.Require & { readonly gardaBundleSource: string };
type Factory = (exports: unknown, require: RuntimeRequire, module: NodeModule, filename: string, dirname: string) => void;
type LoaderFunction = (...args: unknown[]) => unknown;
type RuntimeBundle = (entry: string, main: boolean) => unknown;
// These are captured before any application modules can replace them.
const { readFileSync, realpathSync } = fs;
const nativeRealpath = realpathSync.native;
const { runInThisContext } = Script.prototype;
const parseJson = JSON.parse;
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** Read the bundle digest and physical files that the publication manifest beside the runtime root declares. */
function readPublication(root: string): { sha256: string; files: ReadonlySet<string> } {
    const manifestFile = path.join(path.dirname(root), PUBLICATION_MANIFEST_NAME);
    let manifest: { bundle?: { file?: unknown; sha256?: unknown }; files?: unknown } | undefined;
    try { manifest = parseJson(readFileSync(manifestFile, 'utf8')) as typeof manifest; } catch { /* Refused below. */ }
    const bundle = manifest?.bundle;
    if (!bundle || bundle.file !== path.basename(root) + '/' + BUNDLE_SOURCE_NAME || typeof bundle.sha256 !== 'string'
        || !/^[0-9a-f]{64}$/u.test(bundle.sha256) || !Array.isArray(manifest?.files))
        throw new Error('Runtime bundle has no publication manifest entry: ' + manifestFile);
    return { sha256: bundle.sha256, files: new Set(manifest.files.filter(file => typeof file === 'string')) };
}

/** Compile only the bytes that match the published digest; no code cache is read or written. */
function compileBundle(module: NodeModule, source: string, receipt: SourceReceipt): void {
    const script = new Script('(function(module) {\n' + source + '\n})', { filename: receipt.file });
    const execute = Reflect.apply(runInThisContext, script, []) as (module: NodeModule) => void;
    execute(module);
}

/** Receipts require a startup without NODE_OPTIONS, loader hooks or any preload other than this bootstrap. */
function isSupportedStartup(): boolean {
    const startup = process.execArgv;
    let supportedStartup = !process.env.NODE_OPTIONS;
    for (let index = 0; index < startup.length; index++) {
        const option = startup[index];
        if (option === '-r' || option === '--require') {
            const target = startup[++index];
            try { if (!target || require.resolve(target) !== __filename) supportedStartup = false; }
            catch { supportedStartup = false; }
        } else if (option.startsWith('--require=') || option.startsWith('--loader') || option.startsWith('--import')) supportedStartup = false;
    }
    return supportedStartup;
}

/** Compile and register the published bundle of one runtime root before any of its modules runs. */
function admitBundle(root: string, receipts: WeakMap<NodeModule, SourceReceipt>) {
    const file = path.join(root, BUNDLE_SOURCE_NAME);
    // Native resolution also applies the update handoff's loader boundary.
    if (require.resolve(file) !== file || nativeRealpath(file) !== file) throw new Error('Runtime bundle escapes its root: ' + file);
    const publication = readPublication(root);
    // Compile exactly the bytes that were hashed, whatever loader hooks or startup options are active.
    const bytes = readFileSync(file);
    const receipt = Object.freeze({ file, sha256: hash(bytes) });
    if (receipt.sha256 !== publication.sha256) throw new Error('Runtime bundle differs from its publication manifest: ' + file);
    const bundleModule = new Module(file, module);
    bundleModule.filename = file;
    bundleModule.paths = (Module as unknown as { _nodeModulePaths(pathname: string): string[] })._nodeModulePaths(root);
    compileBundle(bundleModule, bytes.toString('utf8'), receipt);
    bundleModule.loaded = true;
    require.cache[file] = bundleModule;
    receipts.set(bundleModule, receipt);
    return { bundleModule, receipt, publishedFiles: publication.files };
}

/** Resolve a relative request inside the bundle; undefined leaves it to the native loader. */
function resolveBundledId(factories: Record<string, Factory>, base: string, request: string): string | undefined {
    if (!request.startsWith('.')) return undefined;
    const relative = path.posix.join(base, request).replace(/\/$/u, '');
    if (!request.endsWith('/')) {
        if (Object.hasOwn(factories, relative)) return relative;
        if (Object.hasOwn(factories, relative + '.js')) return relative + '.js';
        if (Object.hasOwn(factories, relative + '.json')) return relative + '.json';
    }
    const index = path.posix.join(relative, 'index.js');
    if (Object.hasOwn(factories, index)) return index;
    return undefined;
}

/** Run bundled modules with the native module contract: one cached instance, parent link and receipt for each. */
function createRuntimeBundle(root: string, receipts: WeakMap<NodeModule, SourceReceipt>): RuntimeBundle {
    const { bundleModule, receipt, publishedFiles } = admitBundle(root, receipts);
    const factories = Object.freeze(bundleModule.exports) as Record<string, Factory>;
    const cache = Object.create(require.cache) as NodeJS.Require['cache'];
    const nativeResolve = Module as unknown as {
        _resolveFilename(request: string, module: NodeModule, main: boolean, options?: { paths?: string[] }): string
    };
    let mainModule = require.main;

    function instantiate(id: string, parent?: NodeModule, main = false): unknown {
        const filename = path.join(root, id);
        const cached = Object.hasOwn(cache, filename) ? cache[filename] : undefined;
        if (cached) {
            if (parent && !parent.children.includes(cached)) parent.children.push(cached);
            return cached.exports;
        }
        if (!Object.hasOwn(factories, id)) throw new Error('Unknown runtime bundle module: ' + id);
        const child = new Module(main ? '.' : filename, parent);
        const dirname = path.dirname(filename);
        child.filename = filename;
        child.path = dirname;
        child.paths = (Module as unknown as { _nodeModulePaths(pathname: string): string[] })._nodeModulePaths(dirname);
        cache[filename] = child;
        if (main) mainModule = child;
        const base = path.posix.dirname(id);
        const localRequire = ((request: string) => {
            const target = resolveBundledId(factories, base, request);
            if (target !== undefined) return instantiate(target, child);
            // A relative module outside the bundle must be a published physical file, never leftover output.
            if (request.startsWith('.') && !publishedFiles.has(path.relative(path.dirname(root),
                nativeResolve._resolveFilename(request, child, false)).split(path.sep).join('/')))
                throw new Error('Runtime bundle module is missing: ' + path.posix.join(base, request));
            return child.require(request);
        }) as RuntimeRequire;
        localRequire.resolve = Object.assign((request: string, options?: { paths?: string[] }) => {
            const target = options ? undefined : resolveBundledId(factories, base, request);
            return target === undefined ? nativeResolve._resolveFilename(request, child, false, options) : path.join(root, target);
        }, { paths: (request: string) => isBuiltin(request) ? null : child.paths });
        localRequire.cache = cache;
        localRequire.extensions = require.extensions;
        localRequire.main = mainModule;
        Object.defineProperty(localRequire, 'gardaBundleSource', { value: receipt.file });
        try {
            Reflect.apply(factories[id], child.exports, [child.exports, localRequire, child, filename, dirname]);
            child.loaded = true;
            receipts.set(child, receipt);
            return child.exports;
        } catch (error) {
            delete cache[filename];
            if (parent) parent.children.splice(parent.children.indexOf(child), 1);
            throw error;
        }
    }
    return (id, main) => instantiate(id, bundleModule, main);
}

/** Compare the observed loader with a pristine child, at most once and only when a consumer asks. */
function createPristineLoaderCheck(actualLoader: string): () => boolean {
    // Bind the verifier's primitives at the same early startup boundary as the loader.
    const spawnPristine = spawnSync;
    const { parse, stringify } = JSON;
    const versions = stringify(process.versions);
    const executable = process.execPath;
    let pristineLoader: boolean | undefined;
    return function hasPristineLoader(): boolean {
        if (pristineLoader !== undefined) return pristineLoader;
        pristineLoader = false;
        // The launcher observes sources immediately. Authenticate the original loader only
        // when a consumer asks for a receipt, using the same fixed pristine child.
        if (process.env.NODE_OPTIONS) return false;
        const nativeLoaderScript = "const M=require('node:module'),C=require('node:crypto'),S=require('node:vm').Script;const f=[M.prototype._compile,M.prototype.load,M._load,M._resolveFilename,M._extensions['.js'],M._extensions['.json'],S,S.prototype.runInThisContext];process.stdout.write(JSON.stringify([process.versions,C.createHash('sha256').update(f.map(x=>Function.prototype.toString.call(x)).join('\\0')).digest('hex')]));";
        try {
            const pristine = spawnPristine(executable, ['-e', nativeLoaderScript],
                { encoding: 'utf8', timeout: 10000, maxBuffer: 65536, windowsHide: true });
            if (pristine.error || pristine.status !== 0) return false;
            const expectedLoader: unknown = parse(pristine.stdout);
            pristineLoader = Array.isArray(expectedLoader) && expectedLoader.length === 2
                && stringify(expectedLoader[0]) === versions && expectedLoader[1] === actualLoader;
        } catch { /* Receipts stay unavailable. */ }
        return pristineLoader;
    };
}

// Observe the exact native loader read. Do not reread after loading and label those
// bytes as the source that Node parsed; a cached/unobserved source stays unavailable.
function createJsonObserver(previousJson: LoaderFunction, receipts: WeakMap<NodeModule, SourceReceipt>): LoaderFunction {
    return function loadJson(this: unknown, module: unknown, filename: unknown): unknown {
        const io = require('node:fs') as { readFileSync: LoaderFunction };
        const nativeRead = io.readFileSync;
        let source: string | null = null, matchingReads = 0;
        function observeRead(this: unknown, ...args: unknown[]): unknown {
            const result = Reflect.apply(nativeRead, this, args);
            if (args[0] === filename && typeof result === 'string') { source = result; matchingReads += 1; }
            return result;
        }
        io.readFileSync = observeRead;
        try {
            const result = Reflect.apply(previousJson, this, [module, filename]);
            try {
                if (matchingReads === 1 && source !== null && typeof filename === 'string'
                    && module !== null && typeof module === 'object') receipts.set(module as NodeModule,
                        { file: filename, sha256: createHash('sha256').update(source, 'utf8').digest('hex') });
            } catch { /* Preserve native JSON loading even if optional receipt capture fails. */ }
            return result;
        } finally { io.readFileSync = nativeRead; }
    };
}

function installLoadedSourceReceipts() {
    const slot = Symbol.for('garda.loaded-source-receipts.v1');
    type CompiledModule = NodeModule & { _compile(source: string, filename: string): unknown; load: LoaderFunction };
    const prototype = Module.prototype as unknown as CompiledModule;
    const previous = prototype._compile;
    const receipts = new WeakMap<NodeModule, SourceReceipt>();
    const bundles = new Map<string, RuntimeBundle>();
    function compile(this: CompiledModule, source: string, filename: string): unknown {
        const result = Reflect.apply(previous, this, [source, filename]);
        try {
            if (typeof source === 'string' && typeof filename === 'string') receipts.set(this,
                { file: filename, sha256: createHash('sha256').update(source, 'utf8').digest('hex') });
        } catch { /* Missing optional receipt must not replace the native module outcome. */ }
        return result;
    }
    function read(module: NodeModule): SourceReceipt | null {
        const found = receipts.get(module); return found ? { ...found } : null;
    }
    function loadBundle(runtimeRoot: string, entry: string, nativeMain?: NodeModule): unknown {
        const root = nativeRealpath(runtimeRoot);
        let bundle = bundles.get(root);
        if (!bundle) {
            bundle = createRuntimeBundle(root, receipts);
            bundles.set(root, bundle);
        }
        return bundle(entry, nativeMain !== undefined && nativeMain === require.main);
    }
    const loader = Object.freeze({ loadBundle, clearBundle(runtimeRoot: string) {
        let root: string;
        try { root = nativeRealpath(runtimeRoot); }
        catch { root = path.resolve(runtimeRoot); }
        bundles.delete(root);
        delete require.cache[path.join(root, BUNDLE_SOURCE_NAME)];
    } });
    if (!isSupportedStartup() || Object.prototype.hasOwnProperty.call(globalThis, slot)) return loader;
    // Do not accept an arbitrary preinstalled _compile closure merely because its text is hashable.
    const nativeModule = Module as unknown as { _load: LoaderFunction; _resolveFilename: LoaderFunction; _extensions: Record<string, LoaderFunction> };
    const actualLoader = createHash('sha256').update([previous, prototype.load, nativeModule._load,
        nativeModule._resolveFilename, nativeModule._extensions['.js'], nativeModule._extensions['.json'],
        Script, runInThisContext]
        .map(fn => Function.prototype.toString.call(fn)).join('\0')).digest('hex');
    const hasPristineLoader = createPristineLoaderCheck(actualLoader);
    // Bind both the actual executing installer (including admission logic) and its current bytes.
    // No self-read is claimed as proof of what Node compiled before this module began executing.
    let sha256: string;
    try { sha256 = createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'); }
    catch { return loader; }
    const previousJson = nativeModule._extensions['.json'];
    const loadJson = createJsonObserver(previousJson, receipts);
    try {
        prototype._compile = compile;
        nativeModule._extensions['.json'] = loadJson;
        Object.defineProperty(globalThis, slot, { value: Object.freeze({ version: 1,
            get read() { return hasPristineLoader() ? read : undefined; }, file: __filename, sha256,
            // The installer's own text does not contain these steps, so each one is bound by name.
            issuer: createHash('sha256').update([installLoadedSourceReceipts, isSupportedStartup, admitBundle, resolveBundledId,
                createRuntimeBundle, createPristineLoaderCheck, createJsonObserver, compileBundle, previous]
                .map(fn => Function.prototype.toString.call(fn)).join('')).digest('hex') }),
            configurable: false, writable: false, enumerable: false });
    } catch {
        if (prototype._compile === compile) prototype._compile = previous;
        if (nativeModule._extensions['.json'] === loadJson) nativeModule._extensions['.json'] = previousJson;
    }
    return loader;
}

const runtimeLoader = installLoadedSourceReceipts();
export const loadRuntimeBundle = runtimeLoader.loadBundle;
export const clearRuntimeBundle = runtimeLoader.clearBundle;

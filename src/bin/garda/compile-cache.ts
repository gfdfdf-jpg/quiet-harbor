import * as moduleRuntime from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

// Keep this launcher free of local imports: enable caching before loading them.
// Keep the inline path equal to resolveNodeCompileCacheRoot (covered by tests).
// Drop the global flags the CLI accepts anywhere; any spelling of --check-only keeps the cache off.
const [command, gate, ...options] = process.argv.slice(2)
    .filter(arg => arg !== '--no-color' && arg !== '--offline' && arg !== '--force-network');
const reviewerSelfCheck = command === 'gate' && gate === 'record-review-result'
    && options.some(arg => arg === '--check-only' || arg.startsWith('--check-only='));
try {
    if (!reviewerSelfCheck && typeof moduleRuntime.enableCompileCache === 'function') {
        moduleRuntime.enableCompileCache(path.join(os.homedir(), '.cache', 'garda', 'node-compile'));
    }
} catch { /* Node can run normally without a disk compile cache. */ }

// Test-only clock/measurement adapter. The installed launcher installs its own genuine source-receipt
// bootstrap before importing application code. No loader, source or receipt is replaced here.
const fs = require('node:fs');
const path = require('node:path');
const offset = Number(process.env.GARDA_SYNTHETIC_NATIVE_CLOCK_MS);
if (!Number.isFinite(offset)) throw new Error('Invalid native walk clock offset');
const RealDate = Date;
globalThis.Date = class extends RealDate {
    constructor(...values) { super(...(values.length ? values : [RealDate.now() + offset])); }
    static now() { return RealDate.now() + offset; }
};
const launcher = path.resolve('garda-agent-orchestrator/bin/garda.js');
const cli = require(launcher);
// The published runtime is one authenticated bundle. Load observed modules through the launcher's own
// bootstrap so they are the exact instances the CLI uses; there are no per-file modules to require.
const { BUNDLE_SOURCE_NAME, loadRuntimeBundle } = require(path.join(path.dirname(launcher), 'garda', 'derivation-source-receipts.js'));
const runtimeRoot = fs.realpathSync.native('garda-agent-orchestrator/dist/src');
const runtime = id => loadRuntimeBundle(runtimeRoot, id);
const { installRecordedWorkObserver, installLoadedFileObserver } = require('./walk-recorded-work-observer.cjs');
installRecordedWorkObserver(runtime('core/invocation-read-observation.js'), runtime('core/next-step-measurement.js'));
installLoadedFileObserver(runtime('core/loaded-code-identity.js'), runtime('core/invocation-file-observation.js'),
    runtime('core/next-step-measurement.js'), require.cache[path.join(runtimeRoot, BUNDLE_SOURCE_NAME)]);
if (process.env.GARDA_STAND_COUNTER_ATTRIBUTION === '1') require('./walk-counter-attribution.cjs').installCounterAttribution(
    require('node:fs'), runtime('core/next-step-measurement.js'));
void cli.main(process.argv.slice(2)).catch(error => {
    console.error(error);
    process.exitCode = 1;
});

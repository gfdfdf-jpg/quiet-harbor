import test from 'node:test';
import assert from 'node:assert/strict';
import { uncoveredCompileRoots } from '../../../../src/gates/compile/compile-gate';

test('multi-root compile warns about omitted modules without claiming coverage of opaque builds', () => {
    const command = 'npm --prefix node-ts run build && mvn -f java-maven/pom.xml compile';
    const swift = 'swift-lib/Sources/Clock.swift';
    assert.match(uncoveredCompileRoots(command, [swift]) ?? '', /Swift .*swift-lib.*workflow set .*--compile-gate-command/u);
    assert.equal(uncoveredCompileRoots(command, ['node-ts/src/app.ts', 'java-maven/App.java']), null);
    assert.equal(uncoveredCompileRoots(command + ' && swift build --package-path swift-lib', [swift]), null);
    assert.equal(uncoveredCompileRoots('node scripts/build.js', [swift]), null);
});

test('a nested build root does not imply coverage of its siblings', () => {
    const command = 'npm --prefix apps/web run build';
    const swift = 'apps/ios/Sources/Clock.swift';
    assert.match(uncoveredCompileRoots(command, [swift]) ?? '', /Swift .*apps\/ios/u);
    assert.equal(uncoveredCompileRoots(command, ['apps/web/src/app.ts']), null);
    assert.equal(uncoveredCompileRoots(command + ' && swift build --package-path apps/ios', [swift]), null);
});

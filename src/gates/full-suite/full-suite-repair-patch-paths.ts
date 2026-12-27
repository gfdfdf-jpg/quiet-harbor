import { parseNumstatZ } from '../../core/git-path-output';
import { normalizeGitPath } from './full-suite-repair-contracts';
import type { CapturedPatchEvidence, PatchPathRecord } from './full-suite-repair-contracts';
import { hasPatchContent } from './full-suite-repair-capture';
import { gitFailureMessage, runGitStatus, validateManifestRelativePath } from './full-suite-repair-manifest';

export function decodeGitExtendedHeaderPath(rawValue: string): string {
    if (!rawValue.startsWith('"')) {
        return rawValue;
    }
    if (!rawValue.endsWith('"') || rawValue.length < 2) {
        throw new Error(`malformed quoted Git path: ${rawValue}`);
    }
    const bytes: number[] = [];
    const content = rawValue.slice(1, -1);
    for (let index = 0; index < content.length;) {
        const character = content[index];
        if (character !== '\\') {
            const codePoint = content.codePointAt(index);
            if (codePoint === undefined) {
                break;
            }
            bytes.push(...Buffer.from(String.fromCodePoint(codePoint), 'utf8'));
            index += codePoint > 0xFFFF ? 2 : 1;
            continue;
        }
        index += 1;
        if (index >= content.length) {
            throw new Error(`malformed Git path escape: ${rawValue}`);
        }
        const escaped = content[index];
        if (/[0-7]/u.test(escaped)) {
            let octal = escaped;
            index += 1;
            while (index < content.length && octal.length < 3 && /[0-7]/u.test(content[index])) {
                octal += content[index];
                index += 1;
            }
            const octalByte = Number.parseInt(octal, 8);
            if (octalByte > 0xFF) {
                throw new Error(`Git path octal escape exceeds one byte: ${rawValue}`);
            }
            bytes.push(octalByte);
            continue;
        }
        const simpleEscapes: Record<string, number> = {
            a: 0x07,
            b: 0x08,
            t: 0x09,
            n: 0x0A,
            v: 0x0B,
            f: 0x0C,
            r: 0x0D,
            '"': 0x22,
            '\\': 0x5C
        };
        if (!(escaped in simpleEscapes)) {
            throw new Error(`unsupported Git path escape \\${escaped}: ${rawValue}`);
        }
        bytes.push(simpleEscapes[escaped]);
        index += 1;
    }
    const rawBytes = Buffer.from(bytes);
    const decoded = rawBytes.toString('utf8');
    if (!Buffer.from(decoded, 'utf8').equals(rawBytes)) {
        throw new Error(`Git path is not valid UTF-8: ${rawValue}`);
    }
    return decoded;
}

export function parsePatchExtendedPathRecords(repoRoot: string, patchContent: Buffer, label: string): {
    records: PatchPathRecord[];
    violations: string[];
} {
    const records: PatchPathRecord[] = [];
    const violations: string[] = [];
    let pending: { kind: 'rename' | 'copy'; path: string } | null = null;
    const lines = patchContent.toString('utf8').replace(/\r\n/gu, '\n').split('\n');
    for (const line of lines) {
        const fromMatch = /^(rename|copy) from (.+)$/u.exec(line);
        if (fromMatch) {
            if (pending) {
                violations.push(`${label} has an incomplete ${pending.kind} path pair.`);
            }
            try {
                pending = {
                    kind: fromMatch[1] as 'rename' | 'copy',
                    path: normalizeGitPath(decodeGitExtendedHeaderPath(fromMatch[2]))
                };
            } catch (error: unknown) {
                violations.push(error instanceof Error ? error.message : String(error));
                pending = null;
            }
            continue;
        }
        const toMatch = /^(rename|copy) to (.+)$/u.exec(line);
        if (!toMatch) {
            continue;
        }
        const kind = toMatch[1] as 'rename' | 'copy';
        if (!pending || pending.kind !== kind) {
            violations.push(`${label} has an unmatched ${kind} destination path.`);
            pending = null;
            continue;
        }
        try {
            const destinationPath = normalizeGitPath(decodeGitExtendedHeaderPath(toMatch[2]));
            const pair = [pending.path, destinationPath];
            pair.forEach((entry, index) => {
                violations.push(...validateManifestRelativePath(
                    repoRoot,
                    entry,
                    `${label} ${kind} path ${records.length + 1}.${index + 1}`
                ));
            });
            records.push({ paths: pair });
        } catch (error: unknown) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
        pending = null;
    }
    if (pending) {
        violations.push(`${label} has an incomplete ${pending.kind} path pair.`);
    }
    return { records, violations };
}

export function parsePatchNumstatRecords(
    repoRoot: string,
    patch: CapturedPatchEvidence,
    patchContent: Buffer | null,
    label: string
): {
    records: PatchPathRecord[];
    violations: string[];
} {
    if (!hasPatchContent(patch)) {
        return { records: [], violations: [] };
    }
    if (!patchContent) {
        return { records: [], violations: [`${label} validated content snapshot is unavailable.`] };
    }
    const args = ['apply', '--numstat', '-z', '-'];
    const result = runGitStatus(repoRoot, args, patchContent);
    if (result.status !== 0) {
        return { records: [], violations: [gitFailureMessage(args, result)] };
    }
    const records: PatchPathRecord[] = [];
    const violations: string[] = [];
    let entries: ReturnType<typeof parseNumstatZ> = [];
    try {
        entries = parseNumstatZ(result.stdout);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(message.includes('invalid counters')
            ? `${label} has invalid numstat counters.`
            : message.includes('incomplete rename/copy')
                ? `${label} has incomplete rename/copy path evidence.`
                : `${label} has malformed git apply --numstat output.`);
    }
    for (const entry of entries) {
        const rawPaths = entry.previousPath === null ? [entry.path] : [entry.previousPath, entry.path];
        const normalizedPaths = rawPaths.map(normalizeGitPath);
        normalizedPaths.forEach((entry, pathIndex) => {
            violations.push(...validateManifestRelativePath(
                repoRoot,
                entry,
                `${label} changed path ${records.length + 1}.${pathIndex + 1}`
            ));
        });
        records.push({ paths: normalizedPaths });
    }
    if (records.length === 0 && violations.length === 0) {
        violations.push(`${label} declares content but contains no changed paths.`);
    }
    const extendedRecords = parsePatchExtendedPathRecords(repoRoot, patchContent, label);
    records.push(...extendedRecords.records);
    violations.push(...extendedRecords.violations);
    return { records, violations };
}

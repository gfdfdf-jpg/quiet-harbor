import * as fs from 'node:fs';
import * as path from 'node:path';

import { collectMarkdownAnchors, collectMarkdownTargets } from './markdown-link-scan';
import {
    formatGitFailure,
    isGitTracked,
    readTextFileIfExists,
    runGit
} from './shared';

export interface ReleaseMetadataContractResult {
    passed: boolean;
    details: string[];
}

function pathIsInsideRoot(rootPath: string, candidatePath: string): boolean {
    const relativePath = path.relative(rootPath, candidatePath);
    return relativePath === '' || (
        relativePath !== '..'
        && !relativePath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativePath)
    );
}

interface RepositoryRoot {
    lexicalPath: string;
    realPath: string;
}

type RepositoryPathResolution =
    | { status: 'inside'; realPath: string }
    | { status: 'missing' }
    | { status: 'outside' }
    | { status: 'unresolvable' };

function resolveRepositoryPath(root: RepositoryRoot, candidatePath: string): RepositoryPathResolution {
    if (!pathIsInsideRoot(root.lexicalPath, candidatePath)) {
        return { status: 'outside' };
    }
    if (!fs.existsSync(candidatePath)) {
        return { status: 'missing' };
    }
    try {
        const realPath = fs.realpathSync.native(candidatePath);
        return pathIsInsideRoot(root.realPath, realPath)
            ? { status: 'inside', realPath }
            : { status: 'outside' };
    } catch (_error) {
        return { status: 'unresolvable' };
    }
}

export function validateReleaseTagAssignment(
    repoRoot: string,
    version: string | null
): ReleaseMetadataContractResult {
    if (!version) {
        return {
            passed: false,
            details: ['Package version is unavailable, so release-tag uniqueness cannot be checked.']
        };
    }

    const tagName = `v${version}`;
    const tagRef = `refs/tags/${tagName}`;
    const tagLookup = runGit(repoRoot, ['show-ref', '--verify', '--quiet', tagRef]);
    if (tagLookup.status === 1 && !tagLookup.error) {
        return {
            passed: true,
            details: [`Local release tag ${tagName} is not assigned yet.`]
        };
    }
    if (tagLookup.status !== 0 || tagLookup.error) {
        return {
            passed: false,
            details: [formatGitFailure(`Unable to inspect local release tag ${tagName}`, tagLookup)]
        };
    }

    const tagCommit = runGit(repoRoot, ['rev-parse', '--verify', `${tagRef}^{commit}`]);
    const headCommit = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (tagCommit.status !== 0 || tagCommit.error) {
        return {
            passed: false,
            details: [formatGitFailure(`Unable to resolve local release tag ${tagName}`, tagCommit)]
        };
    }
    if (headCommit.status !== 0 || headCommit.error) {
        return {
            passed: false,
            details: [formatGitFailure('Unable to resolve release candidate HEAD', headCommit)]
        };
    }

    const tagSha = String(tagCommit.stdout || '').trim();
    const headSha = String(headCommit.stdout || '').trim();
    return {
        passed: false,
        details: [
            tagSha === headSha
                ? `Local release tag ${tagName} already exists at HEAD ${headSha}; release readiness requires an unassigned version.`
                : `Local release tag ${tagName} already points at ${tagSha || 'unknown'}, while the release candidate HEAD is ${headSha || 'unknown'}.`
        ]
    };
}

export function validateChangelogReleaseSection(
    repoRoot: string,
    version: string | null
): ReleaseMetadataContractResult {
    const relativePath = 'CHANGELOG.md';
    const changelog = readTextFileIfExists(path.join(repoRoot, relativePath));
    if (changelog === null) {
        return { passed: false, details: [`Missing ${relativePath}.`] };
    }

    const headings = [...changelog.matchAll(/^##[ \t]+([^\s#]+)[ \t]*$/gmu)];
    const targetVersion = version || 'unknown';
    const matchingHeadings = headings.filter((match) => match[1] === targetVersion);
    const firstReleaseVersion = headings[0]?.[1] || 'missing';
    let targetSectionHasEntries = false;
    const targetHeading = matchingHeadings[0];
    if (targetHeading && targetHeading.index !== undefined) {
        const contentStart = targetHeading.index + targetHeading[0].length;
        const remaining = changelog.slice(contentStart);
        const nextHeadingOffset = remaining.search(/^##[ \t]+/mu);
        const section = nextHeadingOffset === -1 ? remaining : remaining.slice(0, nextHeadingOffset);
        targetSectionHasEntries = /^-[ \t]+\S/mu.test(section);
    }

    const normalizedChangelog = changelog.replace(/\r\n?/gu, '\n');
    let releasedHistoryPreserved = true;
    let releasedHistoryDetail = 'released history baseline=none';
    const releaseTags = runGit(repoRoot, ['tag', '--list', 'v[0-9]*', '--sort=-version:refname']);
    let previousReleaseVersion: string | undefined;
    if (releaseTags.status !== 0 || releaseTags.error) {
        releasedHistoryPreserved = false;
        releasedHistoryDetail = formatGitFailure('Unable to enumerate released changelog history', releaseTags);
    } else {
        previousReleaseVersion = String(releaseTags.stdout || '')
            .split(/\r?\n/u)
            .map((tag) => tag.trim())
            .find((tag) => /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(tag) && tag !== `v${targetVersion}`)
            ?.slice(1);
    }
    if (releasedHistoryPreserved && previousReleaseVersion) {
        const historyTag = `v${previousReleaseVersion}`;
        const taggedChangelog = runGit(repoRoot, ['show', `refs/tags/${historyTag}:CHANGELOG.md`]);
        if (taggedChangelog.status !== 0 || taggedChangelog.error) {
            releasedHistoryPreserved = false;
            releasedHistoryDetail = formatGitFailure(
                `Unable to load released changelog history from ${historyTag}`,
                taggedChangelog
            );
        } else {
            const currentHistoryHeading = [...normalizedChangelog.matchAll(/^##[ \t]+([^\s#]+)[ \t]*$/gmu)]
                .find((match) => match[1] === previousReleaseVersion);
            const normalizedTaggedChangelog = String(taggedChangelog.stdout || '').replace(/\r\n?/gu, '\n');
            const taggedHistoryHeading = [...normalizedTaggedChangelog.matchAll(/^##[ \t]+([^\s#]+)[ \t]*$/gmu)]
                .find((match) => match[1] === previousReleaseVersion);
            releasedHistoryPreserved = currentHistoryHeading?.index !== undefined
                && taggedHistoryHeading?.index !== undefined
                && normalizedChangelog.slice(currentHistoryHeading.index)
                    === normalizedTaggedChangelog.slice(taggedHistoryHeading.index);
            releasedHistoryDetail = `released history baseline=${historyTag}; preserved=${releasedHistoryPreserved}`;
        }
    }

    const tracked = isGitTracked(repoRoot, relativePath);
    const passed = Boolean(version)
        && tracked
        && firstReleaseVersion === targetVersion
        && matchingHeadings.length === 1
        && targetSectionHasEntries
        && releasedHistoryPreserved;
    return {
        passed,
        details: [
            `${relativePath} tracked=${tracked}`,
            `first release heading=${firstReleaseVersion}`,
            `Release ${targetVersion} heading count=${matchingHeadings.length}`,
            `Release ${targetVersion} has entries=${targetSectionHasEntries}`,
            releasedHistoryDetail
        ]
    };
}

type LocalLinkResolution =
    | { status: 'resolved'; lexicalPath: string; realPath: string; fragment: string }
    | { status: 'broken'; reason: string }
    | { status: 'not-local' };

function resolveLocalLink(root: RepositoryRoot, sourcePath: string, target: string): LocalLinkResolution {
    if (!target || target.startsWith('/')) {
        return { status: 'not-local' };
    }
    if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) {
        return { status: 'not-local' };
    }

    const fragmentOffset = target.indexOf('#');
    const rawFragment = fragmentOffset === -1 ? '' : target.slice(fragmentOffset + 1);
    const pathAndQuery = fragmentOffset === -1 ? target : target.slice(0, fragmentOffset);
    const targetPath = pathAndQuery.split('?')[0];
    if (!targetPath && !rawFragment) {
        return { status: 'not-local' };
    }
    let decodedTarget = '';
    let fragment = '';
    try {
        decodedTarget = decodeURIComponent(targetPath);
        fragment = decodeURIComponent(rawFragment);
    } catch (_error) {
        return { status: 'broken', reason: 'invalid URI encoding' };
    }
    const lexicalPath = decodedTarget
        ? path.resolve(path.dirname(sourcePath), decodedTarget)
        : sourcePath;
    const targetResolution = resolveRepositoryPath(root, lexicalPath);
    switch (targetResolution.status) {
        case 'outside':
            return { status: 'broken', reason: 'outside repository' };
        case 'missing':
            return { status: 'broken', reason: 'missing target' };
        case 'unresolvable':
            return { status: 'broken', reason: 'unresolvable target' };
        case 'inside':
            return { status: 'resolved', lexicalPath, realPath: targetResolution.realPath, fragment };
    }
}

type AnchorCache = Map<string, Set<string> | null>;

function readMarkdownAnchors(documentPath: string, anchorCache: AnchorCache): Set<string> | null {
    let anchors = anchorCache.get(documentPath);
    if (anchors === undefined) {
        const anchorDocument = readTextFileIfExists(documentPath);
        anchors = anchorDocument === null ? null : collectMarkdownAnchors(anchorDocument);
        anchorCache.set(documentPath, anchors);
    }
    return anchors;
}

function findAnchorProblem(
    root: RepositoryRoot,
    link: Extract<LocalLinkResolution, { status: 'resolved' }>,
    anchorCache: AnchorCache
): string | null {
    if (!link.fragment) {
        return null;
    }
    const anchorDocumentPath = fs.statSync(link.realPath).isDirectory()
        ? path.join(link.lexicalPath, 'README.md')
        : link.lexicalPath;
    if (!/\.md(?:own)?$/iu.test(anchorDocumentPath)) {
        return null;
    }
    const anchorResolution = resolveRepositoryPath(root, anchorDocumentPath);
    if (anchorResolution.status === 'outside') {
        return 'outside repository';
    }
    if (anchorResolution.status !== 'inside') {
        return 'missing anchor document';
    }
    const anchors = readMarkdownAnchors(anchorResolution.realPath, anchorCache);
    if (anchors === null) {
        return 'missing anchor document';
    }
    return anchors.has(link.fragment) ? null : 'missing anchor';
}

export function validateTrackedMarkdownLinks(repoRoot: string): ReleaseMetadataContractResult {
    const trackedMarkdown = runGit(repoRoot, ['ls-files', '-z', '--', '*.md']);
    if (trackedMarkdown.status !== 0 || trackedMarkdown.error) {
        return {
            passed: false,
            details: [formatGitFailure('Unable to enumerate tracked Markdown files', trackedMarkdown)]
        };
    }

    const normalizedRoot = path.resolve(repoRoot);
    let realRoot = '';
    try {
        realRoot = fs.realpathSync.native(normalizedRoot);
    } catch (_error) {
        return {
            passed: false,
            details: ['Repository root cannot be resolved for Markdown link validation.']
        };
    }
    const root: RepositoryRoot = { lexicalPath: normalizedRoot, realPath: realRoot };
    const relativePaths = String(trackedMarkdown.stdout || '')
        .split('\0')
        .map((entry) => entry.trim())
        .filter((entry) => Boolean(entry) && entry !== 'TASK.md');
    const brokenLinks: string[] = [];
    const anchorCache: AnchorCache = new Map();
    let localTargetsChecked = 0;

    for (const relativePath of relativePaths) {
        const sourcePath = path.join(normalizedRoot, ...relativePath.split('/'));
        const sourceResolution = resolveRepositoryPath(root, sourcePath);
        if (sourceResolution.status !== 'inside') {
            const reason = sourceResolution.status === 'missing'
                ? 'tracked file missing'
                : 'tracked file resolves outside repository';
            brokenLinks.push(`${relativePath} (${reason})`);
            continue;
        }
        const markdown = readTextFileIfExists(sourceResolution.realPath);
        if (markdown === null) {
            brokenLinks.push(`${relativePath} (tracked file missing)`);
            continue;
        }
        const markdownTargets = collectMarkdownTargets(markdown);
        for (const label of markdownTargets.undefinedReferences) {
            brokenLinks.push(`${relativePath} -> [${label}] (undefined reference)`);
        }
        for (const target of markdownTargets.targets) {
            const link = resolveLocalLink(root, sourcePath, target);
            if (link.status === 'not-local') {
                continue;
            }
            if (link.status === 'broken') {
                brokenLinks.push(`${relativePath} -> ${target} (${link.reason})`);
                continue;
            }
            localTargetsChecked += 1;
            const anchorProblem = findAnchorProblem(root, link, anchorCache);
            if (anchorProblem) {
                brokenLinks.push(`${relativePath} -> ${target} (${anchorProblem})`);
            }
        }
    }

    const details = [
        `Tracked Markdown files checked: ${relativePaths.length}`,
        `Local link destinations checked: ${localTargetsChecked}`,
        `Broken relative links: ${brokenLinks.length}`
    ];
    details.push(...brokenLinks.slice(0, 40));
    if (brokenLinks.length > 40) {
        details.push(`... ${brokenLinks.length - 40} more broken relative links`);
    }
    return { passed: brokenLinks.length === 0, details };
}

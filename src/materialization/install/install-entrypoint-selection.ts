import {
    getProviderEntryById,
    getRequiredReviewSkillBridgeHostEntry,
    normalizeProviderId
} from '../../core/provider-registry';
import type { validateInitAnswers } from '../../schemas/init-answers';
import {
    getActiveAgentEntrypointFiles,
    getCanonicalEntrypointFile,
    getGitHubSkillBridgeProfileDefinitions,
    getProviderOrchestratorProfileDefinitions
} from '../common';

/** The entrypoints, provider bridges and review skill bridges that the init answers select. */
export function selectInstallEntrypoints(
    initAnswers: Pick<ReturnType<typeof validateInitAnswers>, 'SourceOfTruth' | 'ActiveAgentFiles'>
) {
    const canonicalEntryFile = getCanonicalEntrypointFile(
        initAnswers.SourceOfTruth
    );
    const activeEntryFilesSeed = initAnswers.ActiveAgentFiles
        ? initAnswers.ActiveAgentFiles.join(', ')
        : null;
    let activeEntryFiles = getActiveAgentEntrypointFiles(
        activeEntryFilesSeed,
        initAnswers.SourceOfTruth
    );
    if (activeEntryFiles.length === 0) {
        activeEntryFiles = [canonicalEntryFile];
    }
    const providerOrchestratorProfiles =
        getProviderOrchestratorProfileDefinitions().filter(
            (profile) => activeEntryFiles.includes(profile.entrypointFile)
        );
    const reviewSkillBridgeHostEntrypoint =
        getRequiredReviewSkillBridgeHostEntry().entrypointFile;

    return {
        canonicalEntryFile,
        /** Set when the selected provider's own entrypoint imports the canonical file. */
        sharedCanonicalEntryFile: getProviderEntryById(normalizeProviderId(initAnswers.SourceOfTruth) ?? '')
            ?.canonicalEntrypointFile ?? null,
        activeEntryFilesSeed,
        activeEntryFiles,
        redirectEntryFiles: activeEntryFiles.filter(
            (entrypointFile) => entrypointFile !== canonicalEntryFile
        ),
        providerOrchestratorProfiles,
        providerBridgePaths: providerOrchestratorProfiles.map(
            (profile) => profile.orchestratorRelativePath
        ),
        reviewSkillBridgeHostEntrypoint,
        githubSkillBridgeProfiles: activeEntryFiles.includes(reviewSkillBridgeHostEntrypoint)
            ? getGitHubSkillBridgeProfileDefinitions()
            : []
    };
}

import { writeContainedFile } from '../../core/contained-filesystem';
import { DEFAULT_SOURCE_OF_TRUTH } from '../../core/constants';
import { readJsonFile } from '../../core/json';
import type { ResolvedUpdateSources } from './update-source';

type InitAnswers = Record<string, unknown>;

/** Older init answers select providers; updated installations always use the shared AGENTS.md rules. */
export function hasProviderAnswers(initAnswers: unknown): boolean {
    const answers = initAnswers as InitAnswers;
    return 'SourceOfTruth' in answers || 'ActiveAgentFiles' in answers || 'ProviderMinimalism' in answers;
}

export function selectSharedAgentRules(sources: ResolvedUpdateSources): ResolvedUpdateSources {
    return {
        ...sources,
        sourceOfTruth: DEFAULT_SOURCE_OF_TRUTH,
        activeAgentFilesSeed: 'AGENTS.md',
        providerMinimalism: true,
        initAnswers: {
            ...sources.initAnswers as InitAnswers,
            SourceOfTruth: DEFAULT_SOURCE_OF_TRUTH, ActiveAgentFiles: 'AGENTS.md', ProviderMinimalism: 'true'
        }
    };
}

export function writeInitAnswers(targetRoot: string, initAnswersPath: string, answers: unknown): void {
    writeContainedFile(targetRoot, initAnswersPath, JSON.stringify(answers, null, 2) + '\n');
}

export function removeProviderAnswers(targetRoot: string, initAnswersPath: string): void {
    const answers = readJsonFile(initAnswersPath) as InitAnswers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new Error('Invalid migrated init answers.');
    delete answers.SourceOfTruth;
    delete answers.ActiveAgentFiles;
    delete answers.ProviderMinimalism;
    writeInitAnswers(targetRoot, initAnswersPath, answers);
}

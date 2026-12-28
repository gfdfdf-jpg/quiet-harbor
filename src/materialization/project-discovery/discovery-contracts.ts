export interface StackEvidence {
    name: string;
    matches: string[];
}

export interface ProjectDiscovery {
    source: string;
    fileCount: number;
    diagnostics: string[];
    detectedStacks: string[];
    stackEvidence: StackEvidence[];
    topLevelDirectories: string[];
    rootFiles: string[];
    runtimePathHints: string[];
    suggestedCommands: string[];
    suggestedCompileGateCommands: string[];
    suggestedFullSuiteValidationCommand: string | null;
    suggestedFullSuiteValidationCommands?: string[];
    relativeFiles: string[];
    sampleFiles: string[];
}

export interface ProjectDiscoveryOptions {
    fallbackScanMaxFiles?: number;
    fallbackScanMaxDirectories?: number;
    fallbackScanMaxElapsedMs?: number;
}

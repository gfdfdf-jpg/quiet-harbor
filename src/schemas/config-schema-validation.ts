import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensurePlainObject } from './shared';
import { getManagedConfigValidators } from './config-artifacts';
import {
    CONFIG_SCHEMAS,
    OPTIONAL_ROOT_CONFIG_NAMES,
    gardaConfigSchema,
    type ConfigSchemaEntry
} from './config-schema-definitions';
import { validateAgainstSchema } from './json-schema-validation';

export { validateAgainstSchema, type SchemaValidationError, type SchemaValidationResult } from './json-schema-validation';

type RuntimeValidator = (input: unknown) => Record<string, unknown>;

export interface ConfigValidationReport {
    passed: boolean;
    rootConfigValid: boolean;
    rootConfigPath: string;
    rootErrors: string[];
    configs: ConfigFileReport[];
}

export interface ConfigFileReport {
    name: string;
    filePath: string;
    exists: boolean;
    parseable: boolean;
    schemaValid: boolean;
    runtimeValid: boolean;
    errors: string[];
}

function readRootConfig(rootConfigPath: string): { valid: boolean; map: Record<string, string> | null; errors: string[] } {
    let valid = false;
    let map: Record<string, string> | null = null;
    const errors: string[] = [];
    try {
        const raw = JSON.parse(fs.readFileSync(rootConfigPath, 'utf8'));
        const rootData = ensurePlainObject(raw, 'garda.config.json');
        const schemaResult = validateAgainstSchema(rootData, gardaConfigSchema as Record<string, unknown>);
        if (!schemaResult.valid) {
            for (const err of schemaResult.errors) {
                errors.push(`${err.path}: ${err.message}`);
            }
        } else {
            valid = true;
            map = getRootConfigMap(rootData);
        }
    } catch (err) {
        errors.push(String((err as Error).message));
    }
    return { valid, map, errors };
}

function validateConfigFile(
    configDir: string,
    entry: ConfigSchemaEntry,
    configuredRelativePath: string,
    runtimeValidator: RuntimeValidator | undefined
): ConfigFileReport {
    const filePath = resolveManifestConfigPath(configDir, configuredRelativePath);
    const report: ConfigFileReport = {
        name: entry.name,
        filePath: filePath ?? path.join(configDir, configuredRelativePath),
        exists: false,
        parseable: false,
        schemaValid: false,
        runtimeValid: false,
        errors: []
    };

    try {
        if (!filePath) {
            report.errors.push(`manifest: '${configuredRelativePath}' must resolve inside live/config.`);
            return report;
        }
        if (!fs.existsSync(filePath)) {
            report.errors.push('File not found.');
            return report;
        }
        report.exists = true;

        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        report.parseable = true;

        const schemaResult = validateAgainstSchema(raw, entry.schema as Record<string, unknown>);
        if (schemaResult.valid) {
            report.schemaValid = true;
        } else {
            for (const err of schemaResult.errors) {
                report.errors.push(`schema: ${err.path}: ${err.message}`);
            }
        }

        if (runtimeValidator) {
            try {
                runtimeValidator(raw);
                report.runtimeValid = true;
            } catch (runtimeErr) {
                report.errors.push(`runtime: ${(runtimeErr as Error).message}`);
            }
        } else {
            report.runtimeValid = true;
        }
    } catch (err) {
        report.errors.push(`parse: ${(err as Error).message}`);
    }
    return report;
}

export function validateAllConfigs(
    bundleRoot: string,
    runtimeValidators?: Record<string, RuntimeValidator>
): ConfigValidationReport {
    const configDir = path.join(bundleRoot, 'live', 'config');
    const rootConfigPath = path.join(configDir, 'garda.config.json');

    const { valid: rootConfigValid, map: rootConfigMap, errors: rootErrors } = readRootConfig(rootConfigPath);
    const configs: ConfigFileReport[] = [];
    const validators = runtimeValidators ?? getManagedValidators();

    if (!rootConfigValid || !rootConfigMap) {
        return {
            passed: false,
            rootConfigValid,
            rootConfigPath,
            rootErrors,
            configs
        };
    }

    for (const entry of CONFIG_SCHEMAS) {
        const configuredRelativePath = rootConfigMap[entry.name];
        if (!configuredRelativePath) {
            continue;
        }
        configs.push(validateConfigFile(configDir, entry, configuredRelativePath, validators[entry.name]));
    }

    return {
        passed: configs.every((report) => report.schemaValid && report.runtimeValid),
        rootConfigValid,
        rootConfigPath,
        rootErrors,
        configs
    };
}

export function formatValidationReport(report: ConfigValidationReport): string {
    const lines: string[] = [];
    lines.push(report.passed ? 'CONFIG_VALIDATION_PASSED' : 'CONFIG_VALIDATION_FAILED');
    lines.push(`RootConfig: ${report.rootConfigValid ? 'valid' : 'INVALID'} (${report.rootConfigPath})`);
    for (const err of report.rootErrors) {
        lines.push(`  root: ${err}`);
    }

    for (const cfg of report.configs) {
        const status = cfg.exists
            ? (cfg.schemaValid && cfg.runtimeValid ? 'PASS' : 'FAIL')
            : 'MISSING';
        lines.push(`  ${cfg.name}: ${status}`);
        for (const err of cfg.errors) {
            lines.push(`    - ${err}`);
        }
    }

    return lines.join('\n');
}

export function formatValidationReportCompact(report: ConfigValidationReport): string {
    const passCount = report.configs.filter((c) => c.schemaValid && c.runtimeValid).length;
    return `${report.passed ? 'CONFIG_VALIDATION_PASSED' : 'CONFIG_VALIDATION_FAILED'}: ${passCount}/${report.configs.length} configs valid, root=${report.rootConfigValid ? 'ok' : 'INVALID'}, root_errors=${report.rootErrors.length}`;
}

function getManagedValidators(): Record<string, RuntimeValidator> {
    return getManagedConfigValidators() as Record<string, RuntimeValidator>;
}

function getRootConfigMap(rootData: Record<string, unknown>): Record<string, string> {
    const rawConfigs = ensurePlainObject(rootData.configs, 'garda.config.json.configs');
    const map: Record<string, string> = {};

    for (const entry of CONFIG_SCHEMAS) {
        const relativePath = rawConfigs[entry.name];
        if (typeof relativePath !== 'string' || relativePath.trim().length === 0) {
            if (OPTIONAL_ROOT_CONFIG_NAMES.has(entry.name)) {
                continue;
            }
            throw new Error(`garda.config.json.configs.${entry.name} must be a non-empty string.`);
        }
        map[entry.name] = relativePath.trim();
    }

    return map;
}

function resolveManifestConfigPath(configDir: string, relativePath: string): string | null {
    const resolvedPath = path.resolve(configDir, relativePath);
    const relativeToConfigDir = path.relative(configDir, resolvedPath);
    if (relativeToConfigDir.startsWith('..') || path.isAbsolute(relativeToConfigDir)) {
        return null;
    }
    return resolvedPath;
}

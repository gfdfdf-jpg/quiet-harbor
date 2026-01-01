export function validateExactKeys(
    value: Record<string, unknown>,
    expectedKeys: readonly string[],
    pathLabel: string,
    violations: string[]
): void {
    for (const key of expectedKeys) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
            violations.push(`Task profile policy snapshot ${pathLabel}.${key} is required.`);
        }
    }
    for (const key of Object.keys(value)) {
        if (!expectedKeys.includes(key)) {
            violations.push(`Task profile policy snapshot ${pathLabel}.${key} is not allowed by schema version 1.`);
        }
    }
}

export function validateLiteral(
    value: unknown,
    expected: string | number | boolean,
    pathLabel: string,
    violations: string[]
): void {
    if (value !== expected) {
        violations.push(`Task profile policy snapshot ${pathLabel} must be ${JSON.stringify(expected)}.`);
    }
}

export function validateStringArray(value: unknown, pathLabel: string, violations: string[]): void {
    if (!Array.isArray(value)) {
        violations.push(`Task profile policy snapshot ${pathLabel} must be an array.`);
        return;
    }
    for (let index = 0; index < value.length; index += 1) {
        if (typeof value[index] !== 'string') {
            violations.push(`Task profile policy snapshot ${pathLabel}[${index}] must be a string.`);
        }
    }
}

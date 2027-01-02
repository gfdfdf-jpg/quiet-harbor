export interface SchemaValidationError {
    path: string;
    message: string;
}

export interface SchemaValidationResult {
    valid: boolean;
    errors: SchemaValidationError[];
}

function validateType(value: unknown, expected: string, jsonPath: string): SchemaValidationError | null {
    if (expected === 'null') {
        return value === null ? null : { path: jsonPath, message: `Expected null, got ${typeof value}.` };
    }
    if (expected === 'array') {
        return Array.isArray(value) ? null : { path: jsonPath, message: `Expected array, got ${typeof value}.` };
    }
    if (expected === 'integer') {
        return typeof value === 'number' && Number.isInteger(value)
            ? null
            : { path: jsonPath, message: `Expected integer, got ${typeof value}.` };
    }
    if (expected === 'object') {
        return (value !== null && typeof value === 'object' && !Array.isArray(value))
            ? null
            : { path: jsonPath, message: `Expected object, got ${Array.isArray(value) ? 'array' : typeof value}.` };
    }
    return typeof value === expected ? null : { path: jsonPath, message: `Expected ${expected}, got ${typeof value}.` };
}

/** Checks that hold for a value of any type: fixed values and combined schemas. */
function validateCombinators(value: unknown, schema: Record<string, unknown>, rootPath: string, errors: SchemaValidationError[]): void {
    const jsonPath = rootPath || '$';

    const constValue = schema.const;
    if ('const' in schema && !schemaValueEquals(value, constValue)) {
        errors.push({ path: jsonPath, message: `Value ${formatSchemaValue(value)} does not match const ${formatSchemaValue(constValue)}.` });
    }

    const enumValues = schema.enum as unknown[] | undefined;
    if (enumValues && !enumValues.some((candidate) => schemaValueEquals(value, candidate))) {
        errors.push({ path: jsonPath, message: `Value ${formatSchemaValue(value)} not in enum [${enumValues.map(formatSchemaValue).join(', ')}].` });
    }

    const notSchema = schema.not as Record<string, unknown> | undefined;
    if (notSchema) {
        const notResult = validateAgainstSchema(value, notSchema, rootPath);
        if (notResult.valid) {
            errors.push({ path: jsonPath, message: 'Value matches forbidden schema.' });
        }
    }

    const allOf = schema.allOf as Array<Record<string, unknown>> | undefined;
    if (allOf) {
        for (const nestedSchema of allOf) {
            const nestedResult = validateAgainstSchema(value, nestedSchema, rootPath);
            errors.push(...nestedResult.errors);
        }
    }

    const anyOf = schema.anyOf as Array<Record<string, unknown>> | undefined;
    if (anyOf && !anyOf.some((nestedSchema) => validateAgainstSchema(value, nestedSchema, rootPath).valid)) {
        errors.push({ path: jsonPath, message: 'Value does not match any allowed schema.' });
    }

    const oneOf = schema.oneOf as Array<Record<string, unknown>> | undefined;
    if (oneOf) {
        const matchCount = oneOf.filter((nestedSchema) => validateAgainstSchema(value, nestedSchema, rootPath).valid).length;
        if (matchCount !== 1) {
            errors.push({ path: jsonPath, message: `Value matches ${matchCount} oneOf schemas; expected exactly 1.` });
        }
    }
}

function validateScalar(value: unknown, schema: Record<string, unknown>, jsonPath: string, errors: SchemaValidationError[]): void {
    const schemaType = schema.type;
    if (schemaType === 'string') {
        const str = value as string;
        const minLength = schema.minLength as number | undefined;
        if (minLength !== undefined && str.length < minLength) {
            errors.push({ path: jsonPath, message: `String length ${str.length} < minimum ${minLength}.` });
        }
    }

    const pattern = schema.pattern as string | undefined;
    if (pattern !== undefined && typeof value === 'string') {
        let regex: RegExp;
        try {
            regex = new RegExp(pattern, 'u');
        } catch {
            errors.push({ path: jsonPath, message: `Invalid schema pattern '${pattern}'.` });
            regex = /(?:)/u;
        }
        if (!regex.test(value)) {
            errors.push({ path: jsonPath, message: `String does not match pattern ${formatSchemaValue(pattern)}.` });
        }
    }

    if (schemaType === 'integer' || schemaType === 'number') {
        const num = value as number;
        const minimum = schema.minimum as number | undefined;
        if (minimum !== undefined && num < minimum) {
            errors.push({ path: jsonPath, message: `Value ${num} < minimum ${minimum}.` });
        }
        const maximum = schema.maximum as number | undefined;
        if (maximum !== undefined && num > maximum) {
            errors.push({ path: jsonPath, message: `Value ${num} > maximum ${maximum}.` });
        }
    }
}

function validateArrayItems(value: readonly unknown[], schema: Record<string, unknown>, rootPath: string, errors: SchemaValidationError[]): void {
    const itemsSchema = schema.items as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(itemsSchema)) {
        if (itemsSchema) {
            for (let i = 0; i < value.length; i++) {
                const itemResult = validateAgainstSchema(value[i], itemsSchema, `${rootPath}[${i}]`);
                errors.push(...itemResult.errors);
            }
        }
        return;
    }
    const positionalItemCount = Math.min(value.length, itemsSchema.length);
    for (let i = 0; i < positionalItemCount; i++) {
        const itemResult = validateAgainstSchema(value[i], itemsSchema[i], `${rootPath}[${i}]`);
        errors.push(...itemResult.errors);
    }
    if (value.length <= itemsSchema.length) {
        return;
    }
    const additionalItems = schema.additionalItems;
    if (additionalItems === false) {
        errors.push({
            path: `${rootPath}[${itemsSchema.length}]`,
            message: 'Additional array items are not allowed.'
        });
    } else if (additionalItems && typeof additionalItems === 'object' && !Array.isArray(additionalItems)) {
        for (let i = itemsSchema.length; i < value.length; i++) {
            const itemResult = validateAgainstSchema(
                value[i],
                additionalItems as Record<string, unknown>,
                `${rootPath}[${i}]`
            );
            errors.push(...itemResult.errors);
        }
    }
}

function validateArray(value: readonly unknown[], schema: Record<string, unknown>, rootPath: string, errors: SchemaValidationError[]): void {
    const jsonPath = rootPath || '$';
    const minItems = schema.minItems as number | undefined;
    if (minItems !== undefined && value.length < minItems) {
        errors.push({ path: jsonPath, message: `Array has ${value.length} items, minimum is ${minItems}.` });
    }
    const maxItems = schema.maxItems as number | undefined;
    if (maxItems !== undefined && value.length > maxItems) {
        errors.push({ path: jsonPath, message: `Array has ${value.length} items, maximum is ${maxItems}.` });
    }
    validateArrayItems(value, schema, rootPath, errors);
    if (schema.uniqueItems === true) {
        const seen = new Set<string>();
        for (let i = 0; i < value.length; i++) {
            const serialized = JSON.stringify(value[i]);
            if (seen.has(serialized)) {
                errors.push({ path: `${rootPath}[${i}]`, message: 'Duplicate item in array with uniqueItems constraint.' });
            }
            seen.add(serialized);
        }
    }
    const caseInsensitiveUniqueItemProperties = schema['x-case-insensitive-unique-item-properties'] as unknown;
    if (Array.isArray(caseInsensitiveUniqueItemProperties)) {
        for (const propertyName of caseInsensitiveUniqueItemProperties) {
            if (typeof propertyName === 'string' && propertyName) {
                validateUniqueItemProperty(value, propertyName, rootPath, errors);
            }
        }
    }
    const containsSchema = schema.contains as Record<string, unknown> | undefined;
    if (containsSchema && !value.some((item, index) => validateAgainstSchema(item, containsSchema, `${rootPath}[${index}]`).valid)) {
        errors.push({ path: jsonPath, message: 'Array does not contain an item matching the required schema.' });
    }
}

function validateObject(obj: Record<string, unknown>, schema: Record<string, unknown>, rootPath: string, errors: SchemaValidationError[]): void {
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    const required = schema.required as string[] | undefined;
    const additionalProperties = schema.additionalProperties;

    if (required) {
        for (const key of required) {
            if (!(key in obj)) {
                errors.push({ path: `${rootPath}.${key}`, message: `Required property '${key}' is missing.` });
            }
        }
    }

    if (properties) {
        for (const [key, propSchema] of Object.entries(properties)) {
            if (key in obj) {
                const propResult = validateAgainstSchema(obj[key], propSchema, `${rootPath}.${key}`);
                errors.push(...propResult.errors);
            }
        }
    }

    if (additionalProperties === false && properties) {
        const allowed = new Set(Object.keys(properties));
        for (const key of Object.keys(obj)) {
            if (!allowed.has(key)) {
                errors.push({ path: `${rootPath}.${key}`, message: `Additional property '${key}' is not allowed.` });
            }
        }
    }

    if (typeof additionalProperties === 'object' && additionalProperties !== null) {
        const knownKeys = properties ? new Set(Object.keys(properties)) : new Set<string>();
        for (const [key, val] of Object.entries(obj)) {
            if (!knownKeys.has(key)) {
                const addlResult = validateAgainstSchema(val, additionalProperties as Record<string, unknown>, `${rootPath}.${key}`);
                errors.push(...addlResult.errors);
            }
        }
    }

    const minProperties = schema.minProperties as number | undefined;
    if (minProperties !== undefined && Object.keys(obj).length < minProperties) {
        errors.push({ path: rootPath || '$', message: `Object has ${Object.keys(obj).length} properties, minimum is ${minProperties}.` });
    }
}

/**
 * Validates a JSON value against a JSON Schema subset (draft-07).
 *
 * Supports: type, required, properties, additionalProperties, items,
 * tuple items, additionalItems,
 * enum, const, not, oneOf, anyOf, allOf, contains, pattern, minimum, maximum,
 * minLength, minItems, maxItems, minProperties, uniqueItems, and the local
 * x-case-insensitive-unique-item-properties extension.
 */
export function validateAgainstSchema(value: unknown, schema: Record<string, unknown>, rootPath = ''): SchemaValidationResult {
    const errors: SchemaValidationError[] = [];
    validateCombinators(value, schema, rootPath, errors);

    const jsonPath = rootPath || '$';
    const schemaType = schema.type as string | undefined;
    if (schemaType) {
        const typeError = validateType(value, schemaType, jsonPath);
        if (typeError) {
            errors.push(typeError);
            return { valid: false, errors };
        }
    }

    validateScalar(value, schema, jsonPath, errors);
    if (schemaType === 'array' && Array.isArray(value)) {
        validateArray(value, schema, rootPath, errors);
    }
    if (schemaType === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
        validateObject(value as Record<string, unknown>, schema, rootPath, errors);
    }

    return { valid: errors.length === 0, errors };
}

function validateUniqueItemProperty(
    value: readonly unknown[],
    propertyName: string,
    rootPath: string,
    errors: SchemaValidationError[]
): void {
    const seen = new Map<string, number>();
    for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            continue;
        }
        const propertyValue = (item as Record<string, unknown>)[propertyName];
        if (typeof propertyValue !== 'string') {
            continue;
        }
        const normalizedValue = propertyValue.trim().toLowerCase();
        if (!normalizedValue) {
            continue;
        }
        const firstIndex = seen.get(normalizedValue);
        if (firstIndex !== undefined) {
            errors.push({
                path: `${rootPath}[${i}].${propertyName}`,
                message: `Duplicate case-insensitive '${propertyName}' value '${propertyValue}' also appears at ${rootPath}[${firstIndex}].${propertyName}.`
            });
            continue;
        }
        seen.set(normalizedValue, i);
    }
}

function schemaValueEquals(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function formatSchemaValue(value: unknown): string {
    return typeof value === 'string' ? `'${value}'` : JSON.stringify(value);
}

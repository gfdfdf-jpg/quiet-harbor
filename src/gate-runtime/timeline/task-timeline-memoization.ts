import { countNextStepWork } from '../../core/next-step-measurement';

const MAX_TASK_TIMELINE_MEMOIZED_OBJECTS = 500_000;
const MAX_TASK_TIMELINE_MEMOIZED_DEPTH = 256;

declare const taskTimelineMemoizationKeyBrand: unique symbol;

export interface TaskTimelineMemoizationKey<T> {
    readonly token: symbol;
    readonly [taskTimelineMemoizationKeyBrand]: (value: T) => T;
}

export type TaskTimelineDeepReadonly<T> =
    T extends (...args: never[]) => unknown ? T
        : T extends readonly (infer TValue)[] ? readonly TaskTimelineDeepReadonly<TValue>[]
            : T extends object ? { readonly [TKey in keyof T]: TaskTimelineDeepReadonly<T[TKey]> }
                : T;

export function createTaskTimelineMemoizationKey<T>(description: string): TaskTimelineMemoizationKey<T> {
    const normalizedDescription = String(description || '').trim();
    if (!normalizedDescription) {
        throw new Error('Task timeline memoization key description is required.');
    }
    return Object.freeze({
        token: Symbol(normalizedDescription)
    }) as TaskTimelineMemoizationKey<T>;
}

export function deepFreezeMemoizedValue<T>(value: T): T {
    if (value == null || typeof value !== 'object') {
        return value;
    }

    const visited = new WeakSet<object>();
    const pending: Array<{ value: object; depth: number }> = [{ value, depth: 0 }];
    let objectCount = 0;
    while (pending.length > 0) {
        const current = pending.pop()!;
        if (visited.has(current.value)) {
            continue;
        }
        if (current.depth > MAX_TASK_TIMELINE_MEMOIZED_DEPTH) {
            throw new Error(
                `Task timeline memoized value exceeds the ${MAX_TASK_TIMELINE_MEMOIZED_DEPTH} level depth limit.`
            );
        }
        objectCount += 1;
        countNextStepWork('visit:timeline_memoized_object');
        if (objectCount > MAX_TASK_TIMELINE_MEMOIZED_OBJECTS) {
            throw new Error(
                `Task timeline memoized value exceeds the ${MAX_TASK_TIMELINE_MEMOIZED_OBJECTS} object limit.`
            );
        }
        visited.add(current.value);
        const prototype = Object.getPrototypeOf(current.value) as unknown;
        if (
            ArrayBuffer.isView(current.value)
            || (!Array.isArray(current.value)
                && prototype !== Object.prototype
                && prototype !== null)
        ) {
            throw new Error(
                'Task timeline memoized values may contain only plain objects, arrays, and primitives.'
            );
        }
        for (const child of Object.values(current.value)) {
            countNextStepWork('visit:timeline_memoized_child');
            if (child != null && typeof child === 'object') {
                pending.push({ value: child, depth: current.depth + 1 });
            }
        }
        Object.freeze(current.value);
    }
    return value;
}

export function memoizeTaskTimelineValue<T>(
    memoizedValues: Map<symbol, Map<string, unknown>>,
    key: TaskTimelineMemoizationKey<T>,
    memoKey: string,
    buildValue: () => T
): T {
    let keyValues = memoizedValues.get(key.token);
    if (!keyValues) {
        keyValues = new Map<string, unknown>();
        memoizedValues.set(key.token, keyValues);
    }
    if (!keyValues.has(memoKey)) {
        keyValues.set(memoKey, deepFreezeMemoizedValue(buildValue()));
    }
    return keyValues.get(memoKey) as T;
}

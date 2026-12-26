import { StringDecoder } from 'node:string_decoder';
import type { ChildProcess } from 'node:child_process';

export type OutputStreamName = 'stdout' | 'stderr';

export interface OutputSink {
    write(stream: OutputStreamName, chunk: Buffer, signal: AbortSignal): Promise<void>;
}

export interface OutputCapturePolicy {
    mode: 'full-buffer' | 'head-tail';
    maxBytes?: number;
    headBytes?: number;
    tailBytes?: number;
}

export interface CapturedOutput {
    text: string;
    truncated: boolean;
    originalBytes: number;
}

export interface OutputCapture {
    append(chunk: string): void;
    finish(): CapturedOutput;
}

function sliceChunkToFit(chunk: string, maxBytes: number): string {
    if (maxBytes <= 0 || chunk.length === 0) {
        return '';
    }

    let usedBytes = 0;
    let prefix = '';
    for (const symbol of chunk) {
        const symbolBytes = Buffer.byteLength(symbol, 'utf8');
        if (usedBytes + symbolBytes > maxBytes) {
            break;
        }
        prefix += symbol;
        usedBytes += symbolBytes;
    }
    return prefix;
}

function sliceChunkTailToFit(chunk: string, maxBytes: number): string {
    if (maxBytes <= 0 || chunk.length === 0) {
        return '';
    }

    let usedBytes = 0;
    let suffix = '';
    const symbols = Array.from(chunk);
    for (let index = symbols.length - 1; index >= 0; index -= 1) {
        const symbol = symbols[index];
        const symbolBytes = Buffer.byteLength(symbol, 'utf8');
        if (usedBytes + symbolBytes > maxBytes) {
            break;
        }
        suffix = symbol + suffix;
        usedBytes += symbolBytes;
    }
    return suffix;
}

function resolveCapturePolicy(maxBuffer: number, policy?: OutputCapturePolicy): Required<OutputCapturePolicy> {
    const mode = policy?.mode || 'head-tail';
    const maxBytes = Math.max(0, policy?.maxBytes ?? maxBuffer);
    if (mode === 'full-buffer') {
        return {
            mode,
            maxBytes,
            headBytes: maxBytes,
            tailBytes: 0
        };
    }
    const defaultHeadBytes = Math.floor(maxBytes / 2);
    const defaultTailBytes = maxBytes - defaultHeadBytes;
    return {
        mode,
        maxBytes,
        headBytes: Math.max(0, policy?.headBytes ?? defaultHeadBytes),
        tailBytes: Math.max(0, policy?.tailBytes ?? defaultTailBytes)
    };
}

export function createOutputCapture(maxBuffer: number, capturePolicy?: OutputCapturePolicy): OutputCapture {
    const policy = resolveCapturePolicy(maxBuffer, capturePolicy);
    const chunks: string[] = [];
    let bufferedBytes = 0;
    let originalBytes = 0;
    let truncated = false;
    let headText = '';
    let tailText = '';

    function switchToHeadTail(incomingChunk: string): void {
        const combined = `${chunks.join('')}${incomingChunk}`;
        headText = sliceChunkToFit(combined, policy.headBytes);
        tailText = sliceChunkTailToFit(combined, policy.tailBytes);
        chunks.length = 0;
        bufferedBytes = 0;
        truncated = true;
    }

    return {
        append(chunk: string): void {
            const chunkBytes = Buffer.byteLength(chunk, 'utf8');
            originalBytes += chunkBytes;
            if (policy.mode === 'full-buffer') {
                const remainingBytes = policy.maxBytes - bufferedBytes;
                if (remainingBytes > 0) {
                    const partial = sliceChunkToFit(chunk, remainingBytes);
                    if (partial.length > 0) {
                        chunks.push(partial);
                        bufferedBytes += Buffer.byteLength(partial, 'utf8');
                    }
                }
                truncated = truncated || bufferedBytes < originalBytes;
                return;
            }

            if (!truncated) {
                if (bufferedBytes + chunkBytes <= policy.maxBytes) {
                    chunks.push(chunk);
                    bufferedBytes += chunkBytes;
                    return;
                }
                switchToHeadTail(chunk);
                return;
            }

            tailText = sliceChunkTailToFit(`${tailText}${chunk}`, policy.tailBytes);
        },
        finish(): CapturedOutput {
            if (!truncated) {
                return {
                    text: chunks.join(''),
                    truncated: false,
                    originalBytes
                };
            }
            if (policy.mode === 'full-buffer') {
                return {
                    text: chunks.join(''),
                    truncated: true,
                    originalBytes
                };
            }
            const capturedBytes = Buffer.byteLength(headText, 'utf8') + Buffer.byteLength(tailText, 'utf8');
            const omittedBytes = Math.max(0, originalBytes - capturedBytes);
            const marker = `\n[... output truncated; omitted ${omittedBytes} bytes ...]\n`;
            return {
                text: `${headText}${marker}${tailText}`,
                truncated: true,
                originalBytes
            };
        }
    };
}

export function attachDecodedOutput(
    readable: ChildProcess['stdout'],
    capture: OutputCapture,
    callback?: (chunk: string) => void
): () => void {
    const decoder = new StringDecoder('utf8');
    let finished = false;
    function finish(): void {
        if (finished) return;
        finished = true;
        readable?.removeListener('end', finish);
        readable?.removeListener('close', finish);
        const remainder = decoder.end();
        capture.append(remainder);
        if (remainder) callback?.(remainder);
    }
    readable?.on('data', function (chunk: Buffer | string) {
        if (finished) return;
        const text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        capture.append(text);
        if (text) callback?.(text);
    });
    readable?.once('end', finish);
    readable?.once('close', finish);
    return finish;
}

/** Serializes the writes of both streams and stops waiting for a write once the signal aborts. */
function createSerializedSinkWriter(
    sink: OutputSink,
    signal: AbortSignal
): (stream: OutputStreamName, bytes: Buffer) => Promise<void> {
    let queue = Promise.resolve();
    return function writeSerialized(stream, bytes) {
        const write = queue.then(() => {
            signal.throwIfAborted();
            return sink.write(stream, bytes, signal);
        });
        queue = write.catch(() => undefined);
        return new Promise((resolveWrite, rejectWrite) => {
            const abort = (): void => rejectWrite(new Error('Output sink interrupted.'));
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            void write.then(resolveWrite, rejectWrite).finally(() => signal.removeEventListener('abort', abort));
        });
    };
}

/**
 * Reads both streams into the sink with backpressure. After an abort the streams are only drained into
 * their captures. The returned promise settles when both streams ended; failures go to `onFailure`.
 */
export async function readOutputIntoSink(options: {
    child: ChildProcess;
    sink: OutputSink;
    signal: AbortSignal;
    captures: Readonly<Record<OutputStreamName, OutputCapture>>;
    callbacks: Readonly<Record<OutputStreamName, ((chunk: string) => void) | undefined>>;
    wasDrained: (stream: OutputStreamName) => boolean;
    onFailure: (error: unknown) => void;
}): Promise<void> {
    const { child, signal, captures, callbacks } = options;
    const writeToSink = createSerializedSinkWriter(options.sink, signal);
    const consume = async (stream: OutputStreamName): Promise<void> => {
        const readable = child[stream];
        if (!readable) return;
        const decoder = new StringDecoder('utf8');
        const capture = captures[stream];
        const callback = callbacks[stream];
        let awaitingChunk = true;
        try {
            try {
                for await (const chunk of readable) {
                    awaitingChunk = false;
                    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    const text = decoder.write(bytes);
                    capture.append(text);
                    callback?.(text);
                    if (!signal.aborted) await writeToSink(stream, bytes);
                    awaitingChunk = true;
                }
            } catch (error) {
                const drainedClose = awaitingChunk && options.wasDrained(stream)
                    && (error as NodeJS.ErrnoException)?.code === 'ERR_STREAM_PREMATURE_CLOSE';
                if (!drainedClose) throw error;
            }
            const remainder = decoder.end();
            capture.append(remainder);
            if (remainder) callback?.(remainder);
        } catch (error) {
            options.onFailure(error);
        }
    };
    await Promise.all([consume('stdout'), consume('stderr')]);
}

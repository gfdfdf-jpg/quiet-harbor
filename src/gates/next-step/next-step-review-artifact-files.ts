import * as fs from 'node:fs';

/** Direct presence probe for review artifacts; timeline files use the snapshot-aware check instead. */
export function fileExists(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

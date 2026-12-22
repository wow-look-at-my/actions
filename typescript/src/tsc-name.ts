// tsc names every file with forward slashes. On NT a path from node has backslashes.

import * as path from 'node:path';

/** The name tsc gives the file at p. A table of in-memory files is keyed by it. */
export function tscName(p: string, sep: string = path.sep): string {
	return sep === '\\' ? p.replaceAll('\\', '/') : p;
}

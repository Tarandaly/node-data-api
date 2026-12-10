/**
 * Reads `If-Match` / `If-None-Match` headers: `"v1"`, `W/"v1"`, `v1`, several separated by commas,
 * or `*`. Returns null when the header is absent.
 */
export function parseIfMatch(header: string | undefined | null): string[] | null {
  if (header === undefined || header === null || header.trim() === '') {
    return null;
  }
  const versions: string[] = [];
  for (let part of header.split(',')) {
    part = part.trim();
    if (part.startsWith('W/')) {
      part = part.slice(2);
    }
    part = part.replace(/^"+|"+$/g, '');
    if (part !== '') {
      versions.push(part);
    }
  }
  return versions;
}

export function versionMatches(versions: readonly string[], current: string): boolean {
  return versions.includes('*') || versions.includes(current);
}

export function quote(version: string): string {
  return `"${version}"`;
}

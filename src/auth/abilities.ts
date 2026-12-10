/**
 * Abilities of a token: `<table|*>:<read|create|update|delete|write|*>`, or `*` for everything.
 * `write` means create and update. Abilities only narrow what the resources allow; they never
 * widen it.
 */

export type Action = 'read' | 'create' | 'update' | 'delete';

export const ACTIONS: readonly Action[] = ['read', 'create', 'update', 'delete'];

const PATTERN = /^(\*|[a-z][a-z0-9_]{0,63})(:(\*|read|create|update|delete|write))?$/;

export class Abilities {
  readonly list: readonly string[];

  constructor(abilities: readonly unknown[]) {
    this.list = abilities.filter((ability): ability is string => typeof ability === 'string' && PATTERN.test(ability));
  }

  /**
   * Checks and normalizes abilities given by a developer (`customers` means `customers:*`).
   * Throws when one is invalid or when none is given.
   */
  static normalize(abilities: readonly string[]): string[] {
    const normalized: string[] = [];
    for (const raw of abilities) {
      let ability = raw.trim().toLowerCase();
      if (ability === '') {
        continue;
      }
      if (!PATTERN.test(ability)) {
        throw new TypeError(`Invalid ability "${ability}": use <table|*>:<read|create|update|delete|write|*>, or *.`);
      }
      if (ability !== '*' && !ability.includes(':')) {
        ability += ':*';
      }
      normalized.push(ability);
    }
    if (normalized.length === 0) {
      throw new TypeError('A token needs at least one ability.');
    }
    return [...new Set(normalized)];
  }

  allows(table: string, action: Action): boolean {
    for (const ability of this.list) {
      if (ability === '*') {
        return true;
      }
      const [scope, granted = '*'] = ability.split(':', 2) as [string, string?];
      if (scope !== '*' && scope !== table) {
        continue;
      }
      if (granted === '*' || granted === action) {
        return true;
      }
      if (granted === 'write' && (action === 'create' || action === 'update')) {
        return true;
      }
    }
    return false;
  }
}

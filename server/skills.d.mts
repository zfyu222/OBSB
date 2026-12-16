export type SkillEntry = { name: string; hash: string };
export type SkillDocument = SkillEntry & { content: string };
export function skillName(value: unknown): value is string;
export function skillHash(value: unknown): value is string;
export function skillText(value: unknown): value is string;
export function skillFiles(root: string, modules: { fs: typeof import('node:fs'); path: typeof import('node:path'); crypto: typeof import('node:crypto') }): {
  root: string;
  read(name: string): SkillDocument | null;
  write(name: string, base: string | null, content: string | null): string | null;
  list(withDescriptions: true): (SkillEntry & { description: string })[];
  list(): SkillEntry[];
  digest(text: string): string;
};

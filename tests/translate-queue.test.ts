// translate-queue --apply without the vault clone: only example records may be translated.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { needVault } from '../scripts/lib/vaultfs.ts';
import type { AnyRecord } from '../src/lib/types.ts';

const REPO = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'tq-'));
for (const p of ['scripts', 'src', 'site.config.yaml', 'package.json']) cpSync(join(REPO, p), join(dir, p), { recursive: true });
symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
mkdirSync(join(dir, 'content/views/notes'), { recursive: true });
const note = (id: string, example: boolean) =>
  `---\nid: ${id}\ntype: note\nvisibility: public\n${example ? 'example: true\n' : ''}createdAt: 2026-12-01T12:00:00.000Z\nsubjects: []\n---\n\n订单增加。\n`;
writeFileSync(join(dir, 'content/views/notes/nt-real.md'), note('nt-real', false));
writeFileSync(join(dir, 'content/views/notes/nt-example.md'), note('nt-example', true));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function apply(input: Record<string, Record<string, string>>) {
  const file = join(dir, 'in.json');
  writeFileSync(file, JSON.stringify(input));
  return spawnSync(process.execPath, ['scripts/translate-queue.ts', '--vault', join(dir, 'no-vault'), '--apply', file], { cwd: dir, encoding: 'utf8' });
}

describe('translate-queue without the vault', () => {
  it('refuses to store a translation of a vault record in its public copy only', () => {
    const r = apply({ 'nt-real': { body: 'Orders up.' } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('No vault clone at');
    expect(readFileSync(join(dir, 'content/views/notes/nt-real.md'), 'utf8')).not.toContain('Orders up.');
  });

  it('translates example records, which live only in the public repository', () => {
    const r = apply({ 'nt-example': { body: 'Orders up.' } });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, 'content/views/notes/nt-example.md'), 'utf8')).toContain('Orders up.');
    expect(needVault([{ id: 'a', example: true } as AnyRecord, { id: 'b' } as AnyRecord])).toEqual(['b']);
  });
});

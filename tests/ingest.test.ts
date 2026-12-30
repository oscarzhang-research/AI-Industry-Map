// npm run ingest: the private-terms check covers the title and id taken from the file name, and says when it cannot run.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'ingest-'));
for (const p of ['scripts', 'src', 'site.config.yaml', 'package.json']) cpSync(join(REPO, p), join(dir, p), { recursive: true });
symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
const vault = join(dir, 'vault-clone');
mkdirSync(join(vault, 'vault'), { recursive: true });
writeFileSync(join(vault, 'vault/settings.yaml'), 'privateTerms: [Jane Doe]\n');
const report = join(dir, '2026-12-01 notes for Jane Doe.html');
writeFileSync(report, '<html><body><p>Memory prices rose in November.</p></body></html>');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ingest = (...args: string[]) => spawnSync(process.execPath, ['scripts/ingest-report.ts', report, ...args], { cwd: dir, encoding: 'utf8' });

describe('ingest', () => {
  it('keeps a report private when its file name holds a private term', () => {
    const r = ingest('--vault', vault);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('a term from your private list');
    expect(existsSync(join(dir, 'content/reports/2026-12-01-notes-for-jane-doe'))).toBe(false);
  });

  it('warns when there is no vault settings file to read the private terms from', () => {
    const r = ingest('--vault', join(dir, 'missing'), '--id', '2026-12-01-memory');
    expect(r.stderr).toContain("check for the owner's private terms was skipped");
    expect(r.status).toBe(0);
  });
});

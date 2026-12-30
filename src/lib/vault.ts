// Owner-mode storage: reads and writes the private vault repository and keeps the public repository's
// sanitized copies in sync. Parsed files are cached in this browser by git blob SHA, so later visits
// fetch only what changed (edits made by Claude sessions are picked up the same way).
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { commitFiles, getBlobText, getFile, getRawFile, getTree, gitBlobSha, type FileChange, type TreeEntry } from './github.ts';
import { parseRecordFile, publicProjection, recordPath, serializeRecord } from './records.ts';
import { reportConcerns } from './privacy.ts';
import type { AnyRecord, ReportMeta, SiteConfig } from './types.ts';
import { storageGet, storageSet } from './settings.ts';

const CACHE_KEY = 'aim.vault.cache.v1';

interface CacheEntry {
  sha: string;
  kind: 'record' | 'report';
  data: AnyRecord | ReportMeta;
}

export interface VaultData {
  records: AnyRecord[];
  reports: ReportMeta[];
  vaultPaths: Map<string, string>; // path -> sha
  publicPaths: Map<string, string>;
  loadedAt: string;
}

function readCache(): Record<string, CacheEntry> {
  try {
    return JSON.parse(storageGet(CACHE_KEY) || '{}') as Record<string, CacheEntry>;
  } catch {
    return {};
  }
}

function writeCache(c: Record<string, CacheEntry>) {
  storageSet(CACHE_KEY, JSON.stringify(c));
}

export function clearVaultCache() {
  storageSet(CACHE_KEY, null);
}

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  });
  await Promise.all(workers);
  return out;
}

const isRecordPath = (p: string) => /^vault\/(theses|notes|journal|outlook)\/[^/]+\.md$/.test(p);
const isReportMeta = (p: string) => /^vault\/reports\/[^/]+\/meta\.yaml$/.test(p);

export async function loadVault(token: string, config: SiteConfig, onProgress?: (done: number, total: number) => void): Promise<VaultData> {
  const [vault, pub] = await Promise.all([getTree(token, config.repos.vault), getTree(token, config.repos.public)]);
  const cache = readCache();
  const next: Record<string, CacheEntry> = {};
  const wanted = vault.entries.filter((e) => isRecordPath(e.path) || isReportMeta(e.path));
  const toFetch = wanted.filter((e) => cache[e.path]?.sha !== e.sha);
  let done = 0;
  onProgress?.(0, toFetch.length);
  const fetched = await pool(toFetch, 8, async (e: TreeEntry) => {
    const text = await getBlobText(token, config.repos.vault, e.sha);
    done += 1;
    onProgress?.(done, toFetch.length);
    return { e, text };
  });
  for (const e of wanted) if (cache[e.path]?.sha === e.sha) next[e.path] = cache[e.path];
  for (const { e, text } of fetched) {
    try {
      if (isRecordPath(e.path)) {
        const rec = parseRecordFile(text, e.path);
        next[e.path] = { sha: e.sha, kind: 'record', data: rec };
      } else {
        const meta = parseYaml(text) as ReportMeta;
        const dir = e.path.slice(0, -'meta.yaml'.length);
        meta.url = `${dir}${meta.file || 'report.pdf'}`;
        next[e.path] = { sha: e.sha, kind: 'report', data: meta };
      }
    } catch (err) {
      console.warn('Skipping unreadable vault file', e.path, err);
    }
  }
  writeCache(next);
  const records: AnyRecord[] = [];
  const reports: ReportMeta[] = [];
  for (const [path, entry] of Object.entries(next)) {
    if (entry.kind === 'record') records.push({ ...(entry.data as AnyRecord), origin: 'vault', path });
    else reports.push({ ...(entry.data as ReportMeta), origin: 'vault', visibility: 'private' });
  }
  return {
    records,
    reports,
    vaultPaths: new Map(vault.entries.map((e) => [e.path, e.sha])),
    publicPaths: new Map(pub.entries.map((e) => [e.path, e.sha])),
    loadedAt: new Date().toISOString(),
  };
}

/** A save or delete stopped because the vault file changed since the page loaded it. */
export class VaultConflictError extends Error {}

const CHANGED_ELSEWHERE =
  'This record was changed elsewhere (another tab or device, or a Claude session) after this page loaded it, so it was not saved. Copy anything you typed, then reload the page to see the latest version.';

/** The same record apart from what is kept up to date without the owner: the English translation and the save time. */
function sameApartFromTranslation(a: AnyRecord, b: AnyRecord): boolean {
  const strip = (r: AnyRecord) => {
    const copy = { ...r } as Partial<AnyRecord>;
    delete copy.translation;
    delete copy.updatedAt;
    return serializeRecord(copy as AnyRecord);
  };
  return strip(a) === strip(b);
}

/**
 * Before writing over or deleting a vault file, make sure it is still the version this page loaded:
 * the record being saved was built from that version, and writing it would erase newer edits. When the
 * file changed only in its translation (the morning routine translates the owner's writing), returns the
 * newer file's record so its translation can be carried over.
 */
async function checkVaultFile(token: string, config: SiteConfig, path: string, data: VaultData, loaded: AnyRecord | undefined): Promise<AnyRecord | undefined> {
  const known = data.vaultPaths.get(path);
  const current = await getFile(token, config.repos.vault, path);
  if (current?.sha === known) return undefined;
  if (current && known && loaded) {
    let now: AnyRecord | undefined;
    try {
      now = parseRecordFile(current.text, path);
    } catch {
      now = undefined;
    }
    if (now && sameApartFromTranslation(now, loaded)) {
      data.vaultPaths.set(path, current.sha);
      return now;
    }
  }
  throw new VaultConflictError(CHANGED_ELSEWHERE);
}

/** Where a record lives under `root`: the path it was loaded from (a file's name can differ from its id), else the id's path. */
function pathIn(rec: AnyRecord, root: 'vault' | 'content/views'): string {
  return rec.path?.startsWith(`${root}/`) ? rec.path : recordPath(rec, root);
}

/**
 * Save a record to the vault and publish/unpublish its sanitized copy in the public repo. Stops with a
 * VaultConflictError when the vault file changed since it was loaded. Returns the record as saved, with its path.
 */
export async function saveRecordToGitHub(
  token: string,
  config: SiteConfig,
  rec: AnyRecord,
  data: VaultData,
  previous?: AnyRecord,
): Promise<AnyRecord> {
  const clean = { ...rec };
  delete (clean as { origin?: string }).origin;
  delete (clean as { path?: string }).path;
  // Write back to the file the record came from, or a save would leave the original next to a new copy.
  const loaded = previous ?? rec;
  const loadedPath = pathIn(loaded, 'vault');
  const vaultPath = loaded.type === clean.type ? loadedPath : recordPath(clean, 'vault');
  const asLoaded = data.records.find((r) => r.path === loadedPath) ?? previous;
  const newer = await checkVaultFile(token, config, loadedPath, data, asLoaded);
  if (vaultPath !== loadedPath) await checkVaultFile(token, config, vaultPath, data, undefined);
  if (newer) {
    if (newer.translation) clean.translation = newer.translation;
    else delete clean.translation;
  }
  const text = serializeRecord(clean);
  const vchanges: FileChange[] = [{ path: vaultPath, text }];
  if (loadedPath !== vaultPath && data.vaultPaths.has(loadedPath)) vchanges.push({ path: loadedPath, delete: true });
  await commitFiles(token, config.repos.vault, vchanges, `${clean.type}: ${clean.title || clean.id}`);
  // The sha of what was written, so the next save from this page can tell its own write from someone else's.
  data.vaultPaths.set(vaultPath, await gitBlobSha(text));
  if (loadedPath !== vaultPath) data.vaultPaths.delete(loadedPath);

  const pubPath = recordPath(clean, 'content/views');
  // A public copy must not name private reports or records (a sell-side report's id names the broker).
  const projection = publicProjection(clean, config.defaults.publicHiddenFields, {
    reports: new Set(data.reports.map((r) => r.id)),
    records: new Set(data.records.filter((r) => r.visibility !== 'public' && r.id !== clean.id).map((r) => r.id)),
  });
  if (projection) {
    await commitFiles(token, config.repos.public, [{ path: pubPath, text: serializeRecord(projection) }], `publish ${clean.type}: ${clean.title || clean.id}`);
    data.publicPaths.set(pubPath, 'pending');
  } else if (data.publicPaths.has(pubPath)) {
    await commitFiles(token, config.repos.public, [{ path: pubPath, delete: true }], `unpublish ${clean.type}: ${clean.id}`);
    data.publicPaths.delete(pubPath);
  }
  return { ...clean, path: vaultPath };
}

export async function deleteRecordFromGitHub(token: string, config: SiteConfig, rec: AnyRecord, data: VaultData): Promise<void> {
  const vaultPath = pathIn(rec, 'vault');
  if (data.vaultPaths.has(vaultPath)) {
    await checkVaultFile(token, config, vaultPath, data, data.records.find((r) => r.path === vaultPath) ?? rec);
    await commitFiles(token, config.repos.vault, [{ path: vaultPath, delete: true }], `delete ${rec.type}: ${rec.id}`);
    data.vaultPaths.delete(vaultPath);
  }
  const pubPath = pathIn(rec, 'content/views');
  if (data.publicPaths.has(pubPath)) {
    await commitFiles(token, config.repos.public, [{ path: pubPath, delete: true }], `unpublish ${rec.type}: ${rec.id}`);
    data.publicPaths.delete(pubPath);
  }
}

export interface UploadInput {
  file: File;
  meta: ReportMeta;
  privateTerms?: string[]; // the owner's private terms, when the dialog could read the vault's settings
}

/**
 * Upload a report. PDFs and private HTML go to the vault (vault/reports/<id>/); public HTML research goes to
 * the public repo (content/reports/<id>/), where the site build picks it up.
 */
export async function uploadReport(token: string, config: SiteConfig, input: UploadInput): Promise<ReportMeta> {
  const bytes = new Uint8Array(await input.file.arrayBuffer());
  const isPdf = input.meta.format === 'pdf';
  const meta: ReportMeta = { ...input.meta, file: isPdf ? 'report.pdf' : 'report.html', size: bytes.length };
  delete meta.url;
  delete meta.origin;
  const goesPublic = !isPdf && meta.visibility === 'public' && meta.kind !== 'sell-side';
  if (goesPublic) {
    // Last gate before the public repository, whatever the dialog allowed: the same check the command line runs.
    const concerns = reportConcerns(new TextDecoder().decode(bytes), { meta: stringifyYaml(meta, { lineWidth: 0 }), privateTerms: input.privateTerms });
    if (concerns.length) throw new Error(`Not published: the file may contain ${concerns.join(', ')}. Store it privately, or ask Claude for a version without them.`);
    if (meta.broker || meta.analysts?.length || meta.rating || meta.targetPrice || meta.priceAtReport) throw new Error('Not published: broker details belong to sell-side research, which is always private.');
  }
  const root = goesPublic ? 'content/reports' : 'vault/reports';
  const repo = goesPublic ? config.repos.public : config.repos.vault;
  const metaYaml = stringifyYaml(meta, { lineWidth: 0 });
  await commitFiles(
    token,
    repo,
    [
      { path: `${root}/${meta.id}/${meta.file}`, bytes },
      { path: `${root}/${meta.id}/meta.yaml`, text: metaYaml },
    ],
    `report: ${meta.title}`,
  );
  return { ...meta, origin: goesPublic ? 'public' : 'vault', url: goesPublic ? undefined : `${root}/${meta.id}/${meta.file}` };
}

export async function updateVaultReportMeta(token: string, config: SiteConfig, meta: ReportMeta): Promise<void> {
  const clean = { ...meta };
  const dir = `vault/reports/${clean.id}/`;
  delete clean.url;
  delete clean.origin;
  await commitFiles(token, config.repos.vault, [{ path: `${dir}meta.yaml`, text: stringifyYaml(clean, { lineWidth: 0 }) }], `report meta: ${clean.id}`);
}

/** Download a private file (e.g. a sell-side PDF) and return an object URL for viewing. */
export async function vaultFileUrl(token: string, config: SiteConfig, path: string, type = 'application/pdf'): Promise<string> {
  const buf = await getRawFile(token, config.repos.vault, path);
  return URL.createObjectURL(new Blob([buf], { type }));
}

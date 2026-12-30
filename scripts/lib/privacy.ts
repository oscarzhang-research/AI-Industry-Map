// The privacy scanner lives in src/lib/privacy.ts so the upload dialog and these scripts share one copy.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateTermsFrom } from '../../src/lib/privacy.ts';

export { htmlText, looksLikeBrokerResearch, privacyHits, reportConcerns, scannableText } from '../../src/lib/privacy.ts';

let warned = false;

/**
 * The owner's private terms (names, a school, an employer) from the vault clone's settings; [] without a clone.
 * Says so once on stderr unless `quiet` (validate runs in CI, where there is never a vault).
 */
export function privateTerms(vault: string | undefined, { quiet = false } = {}): string[] {
  const file = vault ? join(vault, 'vault', 'settings.yaml') : '';
  if (file && existsSync(file)) return privateTermsFrom(readFileSync(file, 'utf8'));
  if (!quiet && !warned) {
    warned = true;
    console.warn(`Warning: no vault settings file${file ? ` at ${file}` : ' (vault clone not found)'}, so the check for the owner's private terms was skipped. Clone the vault next to this repository or pass --vault <dir>.`);
  }
  return [];
}

// The privacy scanner lives in src/lib/privacy.ts so the upload dialog and these scripts share one copy.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateTermsFrom } from '../../src/lib/privacy.ts';

export { htmlText, looksLikeBrokerResearch, privacyHits, reportConcerns, scannableText } from '../../src/lib/privacy.ts';

let warned = false;

/**
 * The owner's private terms (names, a school, an employer) from the vault clone's settings; [] when there are none.
 * Says once on stderr why names are not checked, unless `quiet` (validate runs in CI, where there is never a
 * vault): a missing clone is a mistake to fix, an owner who has not listed any terms is not.
 */
export function privateTerms(vault: string | undefined, { quiet = false } = {}): string[] {
  const dir = vault ? join(vault, 'vault') : '';
  const file = dir ? join(dir, 'settings.yaml') : '';
  const terms = file && existsSync(file) ? privateTermsFrom(readFileSync(file, 'utf8')) : [];
  if (!terms.length && !quiet && !warned) {
    warned = true;
    console.warn(
      dir && existsSync(dir)
        ? 'Note: the owner has not listed private terms (privateTerms in the vault\'s vault/settings.yaml), so names, schools and employers are not checked: read the report for them.'
        : "Warning: vault clone not found, so the check for the owner's private terms was skipped. Clone the vault next to this repository or pass --vault <dir>.",
    );
  }
  return terms;
}

import { describe, expect, it } from 'vitest';
import { looksLikeBrokerResearch, privacyHits, privateLifeWord, privateTermsFrom, reportConcerns, scannableText } from '../src/lib/privacy.ts';

describe('privacy scan', () => {
  it('finds personal details wherever a reader could see them', () => {
    expect(reportConcerns('<a href="mailto:someone@example.com">write</a>')).toEqual(['an email address']);
    expect(reportConcerns('<p>call 415-555-0100</p>')).toEqual(['a phone number']);
    expect(reportConcerns('<p>手机：13812345678</p>')).toEqual(['a phone number']);
    expect(reportConcerns('<p>I am on OPT until June.</p>')).toEqual(['visa or ID terms']);
    expect(reportConcerns('<script>const T = { zh: "我的签证快到期了" }</script>')).toEqual(['visa or ID terms in Chinese']);
    expect(reportConcerns('<p data-zh="写给小王的信">x</p>')).toEqual(['personal terms in Chinese']);
    expect(reportConcerns('<p>fine</p>', { meta: 'summary: reach me at me@example.org' })).toEqual(['an email address']);
  });

  it('does not flag ordinary research text', () => {
    const clean = [
      '<img src="logo@2x.png"><script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"></script>',
      '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap" rel="stylesheet">',
      '<p>The company filed a Form F-1 registration statement.</p>',
      '<p>Visa and Mastercard volumes rose.</p><table><tr><td>123</td><td>456</td><td>7890</td></tr></table>',
      '<script>const revenue = [13812345678, 13500000000];</script><p>Revenue was 13500000000 in total.</p>',
    ];
    for (const html of clean) expect(reportConcerns(html)).toEqual([]);
  });

  it("matches the owner's private terms as whole words", () => {
    expect(privacyHits('Thanks to Jordan Lee at Example Capital.', ['Lee'])).toEqual(['a term from your private list']);
    expect(privacyHits('A sleek design.', ['Lee'])).toEqual([]);
    expect(privacyHits('感谢王小明的帮助', ['王小明'])).toEqual(['a term from your private list']);
    expect(privateTermsFrom('tokenExpires: 2027-10-10\nprivateTerms: [Jordan Lee, "Example Capital"]\n')).toEqual(['Jordan Lee', 'Example Capital']);
    expect(privateTermsFrom('privateTerms:\n  - Jordan Lee   # a friend\n  - 王小明\ntokenExpires: 2027-10-10\n')).toEqual(['Jordan Lee', '王小明']);
    expect(privateTermsFrom('tokenExpires: 2027-10-10\n')).toEqual([]);
  });

  it('finds private terms split by whitespace, tags or entities', () => {
    const terms = ['Jane Doe', '张伟', 'Acme University'];
    const flagged = [
      '<p>Prepared for Jane Doe</p>',
      '<p>Prepared for Jane\n    Doe</p>',
      '<p>Prepared for Jane&nbsp;Doe</p>',
      '<p><b>Jane</b> <b>Doe</b></p>',
      '<p><span>张</span>伟</p>',
      '<p>张\n伟</p>',
      '<p>&#24352;&#20255;</p>',
      '<p>&#x5f20;&#x4f1f;</p>',
      '<p>Acme   University alumni</p>',
    ];
    for (const html of flagged) expect(reportConcerns(html, { privateTerms: terms }), html).toEqual(['a term from your private list']);
    expect(reportConcerns('<p>Janet Doherty, a sleek design</p>', { privateTerms: [...terms, 'Lee'] })).toEqual([]);
    expect(reportConcerns('<p>Plain &amp;nbsp; text</p>', { privateTerms: ['nbsp text'] })).toEqual([]); // decoded once only
  });

  it('decodes entities for the built-in checks without loosening them', () => {
    expect(reportConcerns('<p>write to me&#64;example.org</p>')).toEqual(['an email address']);
    expect(reportConcerns('<table><tr><td>+12</td><td>345</td><td>678</td><td>901</td></tr></table>')).toEqual([]);
  });

  it('reads quoted inline items that hold commas', () => {
    expect(privateTermsFrom('privateTerms: ["Doe, Jane", Acme]\n')).toEqual(['Doe, Jane', 'Acme']);
    expect(privateTermsFrom("privateTerms: ['O''Brien', 王小明]  # names\n")).toEqual(["O'Brien", '王小明']);
  });

  it('recognises broker research by its boilerplate', () => {
    expect(looksLikeBrokerResearch('Analyst Certification … Important Disclosures …')).toBe(true);
    expect(looksLikeBrokerResearch('证券研究报告 … 分析师声明 …')).toBe(true);
    expect(looksLikeBrokerResearch('We compare the stock with the consensus price target. Not investment advice.')).toBe(false);
    expect(reportConcerns('<p>Analyst Certification</p><p>Distribution of ratings</p>')).toEqual(["a broker's disclosures (third-party research)"]);
  });

  it('reads attribute values, script strings and comments', () => {
    const text = scannableText('<p title="tip">a</p><script>var s = "in a script";</script><!-- a comment -->');
    for (const part of ['tip', 'in a script', 'a comment']) expect(text).toContain(part);
  });
});

describe('news items stay on the business', () => {
  it('flags private-life words and leaves business language alone', () => {
    expect(privateLifeWord('The CEO admitted an affair with a consultant.')).toBe('an affair');
    expect(privateLifeWord('The founder is divorcing; shares may be split.')).toBe('divorcing');
    expect(privateLifeWord('The Ministry of Foreign Affairs and the head of corporate affairs commented.')).toBeUndefined();
    expect(privateLifeWord('The board opened an independent review; shares fell 5%.')).toBeUndefined();
  });
});

describe('private terms that are hidden or mangled', () => {
  const terms = ['Jane Doe', '张伟'];
  const flagged = (html: string) => reportConcerns(html, { privateTerms: terms }).includes('a term from your private list');

  it('finds a name behind invisible characters and unusual entities', () => {
    expect(flagged('<p>Jane\u200b Doe</p>')).toBe(true); // zero-width space
    expect(flagged('<p>Ja&shy;ne Doe</p>')).toBe(true); // soft hyphen
    expect(flagged('<p>Jane&ensp;Doe</p>')).toBe(true);
    expect(flagged('<p>Jane&nbsp Doe</p>')).toBe(true); // no semicolon: browsers still print a space
    expect(flagged('<p>Jane&amp;nbsp;Doe</p>')).toBe(true); // encoded twice
    expect(flagged('<p>张&#8203;伟</p>')).toBe(true);
  });

  it('finds a name split inside a word by a tag, in a script escape and in a stylesheet string', () => {
    expect(flagged('<p>J<b>ane</b> Doe wrote this.</p>')).toBe(true);
    expect(flagged('<script>const who = "\\u5f20\\u4f1f";</script>')).toBe(true);
    expect(flagged('<style>h1::after { content: "\\5f20 \\4f1f"; }</style>')).toBe(true);
  });

  it('still leaves ordinary text and number tables alone', () => {
    expect(flagged('<p>Janet Doherty covers the sector.</p>')).toBe(false);
    expect(reportConcerns('<table><tr><td>+12</td><td>345</td><td>678</td><td>9012</td></tr></table>', { privateTerms: terms })).toEqual([]);
  });

  it('keeps every item of the private list as written', () => {
    expect(privateTermsFrom(`privateTerms: [007, 1e3, Project: Falcon, null, "Doe, Jane", 'O''Brien', 0x1F]`)).toEqual(['007', '1e3', 'Project: Falcon', 'null', 'Doe, Jane', "O'Brien", '0x1F']);
    expect(privateTermsFrom('tokenExpires: 2027-10-10\nprivateTerms: [Jane Doe, 张伟]   # never publish\n')).toEqual(['Jane Doe', '张伟']);
    expect(privateTermsFrom('privateTerms:\n  - "Doe, Jane"\n  - 007\n  - Project: Falcon\n')).toEqual(['Doe, Jane', '007', 'Project: Falcon']);
  });
});

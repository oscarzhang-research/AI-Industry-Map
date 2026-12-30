import { describe, expect, it } from 'vitest';
import {
  liveTranslationFields,
  makeTranslation,
  materialChange,
  newRecordId,
  parseRecordFile,
  publicProjection,
  recordLanguage,
  serializeRecord,
  slugify,
  sourceHash,
  translatableFields,
  translationState,
  withTranslation,
} from '../src/lib/records.ts';
import type { AnyRecord, NoteRecord, ThesisRecord } from '../src/lib/types.ts';

const HIDDEN = ['target', 'stop', 'scenarios', 'plan', 'position'];

function thesis(extra: Partial<ThesisRecord> = {}): ThesisRecord {
  return {
    id: 'th-2026-10-01-mu-long',
    type: 'thesis',
    visibility: 'public',
    createdAt: '2026-10-01T13:00:00.000Z',
    subject: { kind: 'company', company: 'micron' },
    direction: 'long',
    conviction: 3,
    summary: 'HBM pricing holds through 2027.',
    status: 'active',
    target: { price: 1300, method: 'multiple' },
    stop: { price: 900 },
    scenarios: [{ name: 'bull', price: 1500, prob: 0.3, note: 'tight' }],
    plan: 'Build in thirds.',
    position: 'Small.',
    versions: [{ at: '2026-10-01T13:00:00.000Z', target: 1300, stop: 900, reason: 'Opened' }],
    ...extra,
  };
}

describe('serialize and parse', () => {
  it('round-trips front matter and body', () => {
    const t = thesis({ body: '## Notes\n\nSome **markdown**.' });
    const text = serializeRecord(t);
    expect(text.startsWith('---\nid: th-2026-10-01-mu-long\ntype: thesis\n')).toBe(true);
    const back = parseRecordFile(text, 'vault/theses/x.md');
    expect(back.body).toBe(t.body);
    expect((back as ThesisRecord).target?.price).toBe(1300);
    expect(back.path).toBe('vault/theses/x.md');
    expect(back.createdAt).toBe(t.createdAt); // dates stay ISO strings
  });

  it('drops derived fields when writing', () => {
    const text = serializeRecord({ ...thesis(), origin: 'vault', path: 'x' });
    expect(text).not.toMatch(/origin:|path:/);
  });
});

describe('translation', () => {
  const zh: NoteRecord = {
    id: 'nt-1',
    type: 'note',
    visibility: 'public',
    createdAt: '2026-10-08T00:00:00.000Z',
    subjects: [],
    title: '台积电营收',
    body: '同比增长54.6%。',
  };

  it('detects Chinese and reports a missing translation as pending', () => {
    expect(recordLanguage(zh)).toBe('zh');
    expect(translationState(zh)).toBe('pending');
  });

  it('marks a translation stale when the source changes', () => {
    const tr = { ...zh, translation: { lang: 'en' as const, fields: { title: 'TSMC revenue', body: 'Up 54.6%.' }, sourceHash: sourceHash(translatableFields(zh)), translatedAt: 'x' } };
    expect(translationState(tr)).toBe('translated');
    expect(withTranslation(tr).title).toBe('TSMC revenue');
    expect(translationState({ ...tr, body: '同比增长55%。' })).toBe('stale');
  });

  it('addresses list items by id', () => {
    const t = thesis({
      summary: '看多',
      signals: [{ id: 's1', text: '价格上涨', status: 'pending' }],
    });
    const fields = translatableFields(t);
    expect(fields['signals.s1.text']).toBe('价格上涨');
    const tr = { ...t, translation: { lang: 'en' as const, fields: { summary: 'Long', 'signals.s1.text': 'Prices rise' }, sourceHash: sourceHash(fields), translatedAt: 'x' } };
    const en = withTranslation(tr);
    expect(en.summary).toBe('Long');
    expect(en.signals?.[0].text).toBe('Prices rise');
    expect(t.signals?.[0].text).toBe('价格上涨'); // the original is untouched
  });

  const tracked = () =>
    thesis({
      summary: '看多',
      updates: [{ date: '2026-12-02', text: '与客户交流' }, { date: '2026-12-10', text: '订单增加' }],
      signals: [{ id: 's1', text: '内部消息', status: 'pending' }],
    });
  const english = { summary: 'Long', 'updates.0.text': 'Talked to a client', 'updates.1.text': 'Orders up', 'signals.s1.text': 'Inside info' };

  it('does not show the English of a deleted update on the next one', () => {
    const t = tracked();
    t.translation = makeTranslation(t, english, 'x');
    const edited = { ...t, updates: [t.updates![1]], signals: [] };
    const en = withTranslation(edited);
    expect(en.updates?.[0].text).toBe('订单增加'); // shown in the original until translated again
    expect(en.summary).toBe('Long');
    expect(translationState(edited)).toBe('stale'); // the remaining update is untranslated now
    const pub = publicProjection(edited, HIDDEN) as ThesisRecord;
    expect(pub.translation?.fields).toEqual({ summary: 'Long' });
    expect(liveTranslationFields(pub)).toEqual({ summary: 'Long' });
  });

  it('stays translated when an item is deleted and nothing it shows is untranslated', () => {
    const t = tracked();
    t.translation = makeTranslation(t, english, 'x');
    const edited = { ...t, signals: [] };
    expect(translationState(edited)).toBe('translated');
    const pub = publicProjection(edited, HIDDEN) as ThesisRecord;
    expect(Object.keys(pub.translation!.fields).sort()).toEqual(['summary', 'updates.0.text', 'updates.1.text']);
    expect(translationState(pub)).toBe('translated');
  });

  it('does not show the English of edited text', () => {
    const t = tracked();
    t.translation = makeTranslation(t, english, 'x');
    const edited = { ...t, summary: '看空' };
    expect(withTranslation(edited).summary).toBe('看空');
    expect(translationState(edited)).toBe('stale');
  });

  it('keeps translations stored before per-field hashes while the record is unchanged', () => {
    const t = tracked();
    t.translation = { lang: 'en', fields: english, sourceHash: sourceHash(translatableFields(t)), translatedAt: 'x' };
    expect(liveTranslationFields(t)).toEqual(english);
    // Once it changes, nothing says which list item each position-keyed entry belonged to (here the
    // last update and the signals were removed), so only the fields named by key or id are kept.
    const edited = { ...t, updates: [t.updates![0]], signals: [] };
    expect(translationState(edited)).toBe('stale');
    expect(liveTranslationFields(edited)).toEqual({ summary: 'Long' });
    const pub = publicProjection(edited, HIDDEN) as ThesisRecord;
    expect(pub.translation?.fields).toEqual({ summary: 'Long' });
  });
});

describe('publicProjection', () => {
  it('returns nothing for private records', () => {
    expect(publicProjection(thesis({ visibility: 'private' }), HIDDEN)).toBeNull();
  });

  it('keeps references to private reports and records out of the public copy', () => {
    const priv = { reports: new Set(['2026-08-20-hsbc-sk-hynix-buy']), records: new Set(['nt-2026-10-01-private-note']) };
    const p = publicProjection(thesis({ reports: ['2026-08-20-hsbc-sk-hynix-buy', '2026-10-07-ai-memory-stack'] }), HIDDEN, priv) as ThesisRecord;
    expect(p.reports).toEqual(['2026-10-07-ai-memory-stack']);
    const only = publicProjection(thesis({ reports: ['2026-08-20-hsbc-sk-hynix-buy'] }), HIDDEN, priv) as ThesisRecord;
    expect(only.reports).toBeUndefined();
    const journal = { id: 'jr-1', type: 'journal', visibility: 'public', createdAt: '2026-10-10T00:00:00Z', period: { kind: 'week', start: '2026-10-05', end: '2026-10-09' }, links: ['nt-2026-10-01-private-note', 'th-public'] } as unknown as AnyRecord;
    expect((publicProjection(journal, HIDDEN, priv) as { links: string[] }).links).toEqual(['th-public']);
    const note = { id: 'nt-2', type: 'note', visibility: 'public', createdAt: '2026-10-10T00:00:00Z', text: 'x', source: { kind: 'report', reportId: '2026-08-20-hsbc-sk-hynix-buy', label: 'a broker note' } } as unknown as AnyRecord;
    expect((publicProjection(note, HIDDEN, priv) as { source: { reportId?: string; label?: string } }).source).toEqual({ kind: 'report', label: 'a broker note' });
  });

  it('hides sensitive fields unless shown per thesis', () => {
    const p = publicProjection(thesis(), HIDDEN) as ThesisRecord;
    expect(p.target).toBeUndefined();
    expect(p.stop).toBeUndefined();
    expect(p.scenarios).toBeUndefined();
    expect(p.plan).toBeUndefined();
    expect(p.position).toBeUndefined();
    expect(p.versions?.[0].target).toBeUndefined();
    expect(p.summary).toBe('HBM pricing holds through 2027.');
    const shown = publicProjection(thesis({ publicShow: { target: true } }), HIDDEN) as ThesisRecord;
    expect(shown.target?.price).toBe(1300);
    expect(shown.versions?.[0].target).toBe(1300);
    expect(shown.stop).toBeUndefined();
  });

  it('keeps an up-to-date translation up to date after hiding fields', () => {
    const t = thesis({ summary: '看多存储', plan: '分三次建仓' });
    const fields = translatableFields(t);
    const tr = { ...t, translation: { lang: 'en' as const, fields: { summary: 'Long memory', plan: 'Build in thirds' }, sourceHash: sourceHash(fields), translatedAt: 'x' } };
    const p = publicProjection(tr, HIDDEN) as ThesisRecord;
    expect(p.translation?.fields.plan).toBeUndefined(); // hidden text does not leak through the translation
    expect(translationState(p)).toBe('translated');
  });
});

describe('materialChange', () => {
  it('lists changed core fields only', () => {
    const a = thesis();
    expect(materialChange(a, { ...a, summary: 'changed' })).toEqual([]);
    expect(materialChange(a, { ...a, target: { price: 1400 }, conviction: 4 })).toEqual(['conviction', 'target']);
    expect(materialChange(undefined, a)).toEqual([]);
  });
});

describe('ids', () => {
  it('builds dated slugs', () => {
    expect(slugify('SK hynix: HBM4 — long!')).toBe('sk-hynix-hbm4-long');
    expect(newRecordId('thesis', 'MU long', new Date('2026-10-02T12:00:00Z'))).toBe('th-2026-10-02-mu-long');
  });
});

describe('new record ids', () => {
  it('dates an entry by the day it was written where the site keeps its calendar', async () => {
    const { newRecordId } = await import('../src/lib/records.ts');
    // 8:30pm on Dec 30 in New York is already Dec 31 in UTC.
    const evening = new Date('2026-12-31T01:30:00Z');
    expect(newRecordId('note', 'HBM pricing', evening, 'America/New_York')).toBe('nt-2026-12-30-hbm-pricing');
    expect(newRecordId('note', 'HBM pricing', evening, 'Asia/Shanghai')).toBe('nt-2026-12-31-hbm-pricing');
  });
});

describe('translations stored before per-field hashes', () => {
  it('drops position-keyed English once the record has changed', async () => {
    const { liveTranslationFields, sourceHash, translatableFields, translationState } = await import('../src/lib/records.ts');
    const thesis = {
      id: 'th-2026-10-02-x-long',
      type: 'thesis',
      summary: '看多',
      createdAt: '2026-10-02T14:00:00Z',
      updatedAt: '2026-10-02T14:00:00Z',
      visibility: 'private',
      signals: [{ id: 's1', text: '订单增加' }],
      updates: [
        { date: '2026-10-05', text: '第一条' },
        { date: '2026-10-09', text: '第二条' },
      ],
    } as unknown as AnyRecord;
    const fields = { summary: 'Long', 'signals.s1.text': 'Orders up', 'updates.0.text': 'First', 'updates.1.text': 'Second' };
    // As stored by the old code: a hash of the whole record only.
    const old = { ...thesis, translation: { lang: 'en', fields, sourceHash: sourceHash(translatableFields(thesis)) } } as unknown as AnyRecord;
    expect(liveTranslationFields(old)).toEqual(fields);

    // The owner deletes the first update: the second one now sits at position 0.
    const edited = { ...old, updates: [{ date: '2026-10-09', text: '第二条' }] } as unknown as AnyRecord;
    expect(liveTranslationFields(edited)).toEqual({ summary: 'Long', 'signals.s1.text': 'Orders up' });
    expect(translationState(edited)).toBe('stale');
  });
});

/**
 * Unit tests for the Intent_Contract version decision (Req 2.1, 2.3, 2.4).
 *
 * The worked examples here are the four branches a caller can hit: nothing stored yet, content
 * unchanged, content changed, and a human amend. The universal statement — that re-assembly of
 * unchanged content never mints a version, whatever the contract — belongs to the property test
 * for Req 2.3 (Property 2).
 */

import { describe, expect, it } from 'vitest';

import { contentHash, withContentHash } from './contractHash';
import { FIRST_VERSION, nextVersion } from './contractVersion';
import {
  COMPLETENESS_CATEGORIES,
  type CompletenessEntry,
  type ContextCompleteness,
  type IntentContract,
} from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const completeness = (): ContextCompleteness => {
  const categories = {} as Record<(typeof COMPLETENESS_CATEGORIES)[number], CompletenessEntry>;
  for (const category of COMPLETENESS_CATEGORIES) {
    categories[category] = { state: 'RETRIEVED', reason: null };
  }
  return { categories, partial: false };
};

const ISSUE_REF = 'ari:cloud:jira:site-1:issue/10001';
const PAGE_REF = 'https://example.atlassian.net/wiki/spaces/ENG/pages/12345';

/** A freshly assembled contract: version and content hash are placeholders until stamped. */
const assembled: IntentContract = {
  workItemKey: 'ENG-42',
  version: 0,
  contentHash: '',
  status: 'OK',
  intentSources: [
    {
      ref: ISSUE_REF,
      category: 'WORK_ITEM',
      title: 'Add rate limiting',
      retrievedAt: '2026-02-01T10:00:00.000Z',
    },
    {
      ref: PAGE_REF,
      category: 'CONFLUENCE_PAGE',
      title: 'Rate limiting design',
      retrievedAt: '2026-02-01T10:00:01.000Z',
    },
  ],
  acceptanceCriteria: [
    { id: 'AC-1', text: 'Requests above the limit receive 429', sourceRef: ISSUE_REF },
    { id: 'AC-2', text: 'Limits are configurable per tenant', sourceRef: PAGE_REF },
  ],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: ISSUE_REF }],
  owningTeamAri: 'ari:cloud:teams::team/edge',
  dependencies: [{ serviceAri: 'ari:cloud:graph::service/quota' }],
  goals: [{ ari: 'ari:cloud:jira:site-1:goal/7', title: 'Platform resilience' }],
  priorDecisionRecordIds: ['dr-2'],
  contextCompleteness: completeness(),
  assembledAt: '2026-02-01T10:00:02.000Z',
};

/** The same content as `assembled`, stored as version 3. */
const stored: IntentContract = withContentHash({ ...assembled, version: 3 });

/* -------------------------------------------------------------------------- */
/* First version                                                              */
/* -------------------------------------------------------------------------- */

describe('nextVersion with nothing stored', () => {
  it('creates version 1 stamped with its own content hash (Req 2.1)', () => {
    const decision = nextVersion(null, assembled);

    expect(decision.created).toBe(true);
    expect(decision.previousVersion).toBeNull();
    expect(decision.contract.version).toBe(FIRST_VERSION);
    expect(decision.contract.contentHash).toBe(contentHash(assembled));
    expect(contentHash(decision.contract)).toBe(decision.contract.contentHash);
    expect(decision.contentHash).toBe(decision.contract.contentHash);
  });

  it('treats an undefined latest the same as a null one', () => {
    expect(nextVersion(undefined, assembled)).toEqual(nextVersion(null, assembled));
  });

  it('keeps the assembled content untouched apart from the version stamp', () => {
    const { contract } = nextVersion(null, assembled);

    expect(contract).toEqual({ ...assembled, version: FIRST_VERSION, contentHash: contract.contentHash });
    expect(assembled.version).toBe(0);
    expect(assembled.contentHash).toBe('');
  });
});

/* -------------------------------------------------------------------------- */
/* Unchanged content                                                          */
/* -------------------------------------------------------------------------- */

describe('nextVersion with unchanged content', () => {
  it('returns the stored latest untouched and creates nothing (Req 2.3)', () => {
    const decision = nextVersion(stored, assembled);

    expect(decision.created).toBe(false);
    expect(decision.contract).toBe(stored);
    expect(decision.contract.version).toBe(3);
    expect(decision.previousVersion).toBe(3);
    expect(decision.contentHash).toBe(stored.contentHash);
  });

  it('ignores a fresh assembly instant, fresh retrieval instants, and source order churn', () => {
    const reassembled: IntentContract = {
      ...assembled,
      assembledAt: '2026-03-09T08:15:00.000Z',
      intentSources: [...assembled.intentSources]
        .reverse()
        .map((source) => ({ ...source, retrievedAt: '2026-03-09T08:14:59.000Z' })),
      acceptanceCriteria: [...assembled.acceptanceCriteria].reverse(),
    };

    expect(nextVersion(stored, reassembled).created).toBe(false);
    expect(nextVersion(stored, reassembled).contract).toBe(stored);
  });

  it('is idempotent: feeding the reused version back in reuses it again', () => {
    const once = nextVersion(stored, assembled);
    const twice = nextVersion(once.contract, once.contract);

    expect(twice.created).toBe(false);
    expect(twice.contract).toBe(stored);
  });

  it('does not reuse a stored version whose stamp disagrees with its content', () => {
    const misstamped: IntentContract = { ...stored, contentHash: 'a'.repeat(64) };
    const decision = nextVersion(misstamped, assembled);

    expect(decision.created).toBe(true);
    expect(decision.contract.version).toBe(4);
    expect(decision.contract.contentHash).toBe(contentHash(assembled));
  });
});

/* -------------------------------------------------------------------------- */
/* Changed content                                                            */
/* -------------------------------------------------------------------------- */

describe('nextVersion with changed content', () => {
  it('bumps the stored version by one and restamps the hash (Req 2.1)', () => {
    const amended: IntentContract = {
      ...assembled,
      acceptanceCriteria: [
        ...assembled.acceptanceCriteria,
        { id: 'AC-3', text: 'Limit breaches are logged', sourceRef: ISSUE_REF },
      ],
    };
    const decision = nextVersion(stored, amended);

    expect(decision.created).toBe(true);
    expect(decision.contract.version).toBe(4);
    expect(decision.previousVersion).toBe(3);
    expect(decision.contract.contentHash).toBe(contentHash(amended));
    expect(decision.contract.contentHash).not.toBe(stored.contentHash);
    expect(contentHash(decision.contract)).toBe(decision.contract.contentHash);
  });

  it('stays monotonic over a damaged stored version number', () => {
    const changed: IntentContract = { ...assembled, status: 'INSUFFICIENT_INTENT' };

    expect(nextVersion({ ...stored, version: 0 }, changed).contract.version).toBe(FIRST_VERSION);
    expect(nextVersion({ ...stored, version: -4 }, changed).contract.version).toBe(FIRST_VERSION);
    expect(nextVersion({ ...stored, version: 2.5 }, changed).contract.version).toBe(3);
    expect(nextVersion({ ...stored, version: Number.NaN }, changed).contract.version).toBe(
      FIRST_VERSION,
    );
  });

  it('rejects a latest from another work item rather than counting off its lineage', () => {
    expect(() => nextVersion({ ...stored, workItemKey: 'ENG-9' }, assembled)).toThrow(
      /lineage mismatch: latest belongs to ENG-9, assembled to ENG-42/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Human amend                                                                */
/* -------------------------------------------------------------------------- */

describe('nextVersion on a human amend', () => {
  const amended: IntentContract = {
    ...assembled,
    declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/**', sourceRef: ISSUE_REF }],
  };

  it('records the amending user on the created version (Req 2.4)', () => {
    const decision = nextVersion(stored, amended, 'account-7');

    expect(decision.created).toBe(true);
    expect(decision.contract.version).toBe(4);
    expect(decision.contract.amendedBy).toBe('account-7');
  });

  it('records the amending user on a first version too', () => {
    expect(nextVersion(null, amended, 'account-7').contract.amendedBy).toBe('account-7');
  });

  it('reuses the stored version when the amend changed nothing, recording no amender (Req 2.3)', () => {
    const decision = nextVersion(stored, assembled, 'account-7');

    expect(decision.created).toBe(false);
    expect(decision.contract).toBe(stored);
    expect(decision.contract.amendedBy).toBeUndefined();
  });

  it('leaves no amender on an app-assembled version, even if an earlier one carried it', () => {
    const previouslyAmended: IntentContract = withContentHash({
      ...stored,
      amendedBy: 'account-7',
    });
    const decision = nextVersion(previouslyAmended, { ...amended, amendedBy: 'account-7' });

    expect(decision.created).toBe(true);
    expect('amendedBy' in decision.contract).toBe(false);
  });

  it('treats a blank amender as no amender', () => {
    expect(nextVersion(stored, amended, '   ').contract.amendedBy).toBeUndefined();
    expect(nextVersion(stored, amended, null).contract.amendedBy).toBeUndefined();
    expect(nextVersion(stored, amended, ' account-7 ').contract.amendedBy).toBe('account-7');
  });

  it('does not change the content hash by recording an amender', () => {
    const withAmender = nextVersion(stored, amended, 'account-7');
    const withoutAmender = nextVersion(stored, amended);

    expect(withAmender.contentHash).toBe(withoutAmender.contentHash);
    expect(contentHash(withAmender.contract)).toBe(contentHash(withoutAmender.contract));
  });
});

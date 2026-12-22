/**
 * Unit tests for Intent_Contract canonicalization, hashing, and (de)serialization
 * (Req 2.1, 2.6).
 *
 * The three things worth pinning here are the three the versioning story rests on:
 *
 * 1. the hash ignores collection order, so upstream order churn cannot mint a version;
 * 2. the hash ignores bookkeeping (version, content hash, assembly and retrieval instants,
 *    amending user), so a re-assembly of an unchanged work item reuses its version (Req 2.3);
 * 3. the hash still reacts to every real content change, so an amendment cannot hide inside an
 *    existing version.
 *
 * Fixtures are written out by hand rather than generated: these are the worked examples, and the
 * universal statements belong to the property test for Req 2.6 (Property 1).
 */

import { describe, expect, it } from 'vitest';

import {
  HASH_EXCLUDED_FIELDS,
  canonicalize,
  contentHash,
  deserializeContract,
  serializeContract,
  sha256Hex,
  withContentHash,
} from './contractHash';
import {
  COMPLETENESS_CATEGORIES,
  type CompletenessCategory,
  type CompletenessEntry,
  type ContextCompleteness,
  type IntentContract,
} from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const completeness = (
  overrides: Partial<Record<CompletenessCategory, CompletenessEntry>> = {},
): ContextCompleteness => {
  const categories = {} as Record<CompletenessCategory, CompletenessEntry>;
  for (const category of COMPLETENESS_CATEGORIES) {
    categories[category] = overrides[category] ?? { state: 'RETRIEVED', reason: null };
  }
  return {
    categories,
    partial: COMPLETENESS_CATEGORIES.some(
      (category) => categories[category].state === 'POSSIBLY_OMITTED',
    ),
  };
};

const ISSUE_REF = 'ari:cloud:jira:site-1:issue/10001';
const PAGE_REF = 'https://example.atlassian.net/wiki/spaces/ENG/pages/12345';

const contract: IntentContract = {
  workItemKey: 'ENG-42',
  version: 3,
  contentHash: 'stored-hash-not-recomputed',
  status: 'OK',
  intentSources: [
    { ref: ISSUE_REF, category: 'WORK_ITEM', title: 'Add rate limiting', retrievedAt: '2026-02-01T10:00:00.000Z' },
    { ref: PAGE_REF, category: 'CONFLUENCE_PAGE', title: 'Rate limiting design', retrievedAt: '2026-02-01T10:00:01.000Z' },
  ],
  acceptanceCriteria: [
    { id: 'AC-1', text: 'Requests above the limit receive 429', sourceRef: ISSUE_REF },
    { id: 'AC-2', text: 'Limits are configurable per tenant', sourceRef: PAGE_REF },
  ],
  declaredAreas: [
    { kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: ISSUE_REF },
    { kind: 'COMPONENT', value: 'gateway', sourceRef: ISSUE_REF },
    { kind: 'SERVICE', value: 'edge-proxy', sourceRef: PAGE_REF },
  ],
  owningTeamAri: 'ari:cloud:teams::team/edge',
  dependencies: [
    { serviceAri: 'ari:cloud:graph::service/quota' },
    { workItemAri: 'ari:cloud:jira:site-1:issue/10002' },
  ],
  goals: [
    { ari: 'ari:cloud:jira:site-1:goal/7', title: 'Platform resilience' },
    { ari: 'ari:cloud:jira:site-1:goal/3', title: 'Cost control' },
  ],
  priorDecisionRecordIds: ['dr-9', 'dr-2'],
  contextCompleteness: completeness(),
  assembledAt: '2026-02-01T10:00:02.000Z',
};

const reversed = <T>(items: readonly T[]): T[] => [...items].reverse();

/* -------------------------------------------------------------------------- */
/* sha256Hex                                                                  */
/* -------------------------------------------------------------------------- */

describe('sha256Hex', () => {
  it('matches the published sha256 vectors', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('hashes UTF-8 bytes, so non-ASCII content is covered', () => {
    expect(sha256Hex('résumé — café')).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex('é')).not.toBe(sha256Hex('e'));
  });
});

/* -------------------------------------------------------------------------- */
/* canonicalize                                                               */
/* -------------------------------------------------------------------------- */

describe('canonicalize', () => {
  it('omits version, content hash, assembly and retrieval instants, and the amending user', () => {
    const canonical = canonicalize({ ...contract, amendedBy: 'account-1' });

    for (const field of HASH_EXCLUDED_FIELDS) {
      expect(canonical).not.toContain(field);
    }
    expect(canonical).not.toContain('2026-02-01T10:00:00.000Z');
    expect(canonical).not.toContain('stored-hash-not-recomputed');
  });

  it('keeps the content: work item, status, sources, criteria, areas, completeness', () => {
    const canonical = canonicalize(contract);

    expect(canonical).toContain('"workItemKey":"ENG-42"');
    expect(canonical).toContain('"status":"OK"');
    expect(canonical).toContain(ISSUE_REF);
    expect(canonical).toContain('Requests above the limit receive 429');
    expect(canonical).toContain('src/gateway/**');
    expect(canonical).toContain('"partial":false');
  });

  it('writes object keys in a fixed order, whatever order the contract was built in', () => {
    // Same contract, fields assigned in a different order.
    const shuffled: IntentContract = {
      assembledAt: contract.assembledAt,
      contextCompleteness: contract.contextCompleteness,
      priorDecisionRecordIds: contract.priorDecisionRecordIds,
      goals: contract.goals,
      dependencies: contract.dependencies,
      owningTeamAri: contract.owningTeamAri,
      declaredAreas: contract.declaredAreas,
      acceptanceCriteria: contract.acceptanceCriteria,
      intentSources: contract.intentSources,
      status: contract.status,
      contentHash: contract.contentHash,
      version: contract.version,
      workItemKey: contract.workItemKey,
    };

    expect(canonicalize(shuffled)).toBe(canonicalize(contract));
    expect(canonicalize(contract).indexOf('"acceptanceCriteria"')).toBeLessThan(
      canonicalize(contract).indexOf('"workItemKey"'),
    );
  });

  it('treats an absent optional field and an explicitly undefined one as the same', () => {
    const explicitlyUndefined: IntentContract = { ...contract, owningTeamAri: undefined };
    const { owningTeamAri: _omitted, ...withoutKey } = contract;

    expect(canonicalize(explicitlyUndefined)).toBe(canonicalize(withoutKey as IntentContract));
  });

  it('does not reorder the caller’s arrays', () => {
    const sources = [...contract.intentSources];
    canonicalize(contract);

    expect(contract.intentSources).toEqual(sources);
    expect(contract.intentSources[0]?.ref).toBe(ISSUE_REF);
  });
});

/* -------------------------------------------------------------------------- */
/* contentHash: stability                                                     */
/* -------------------------------------------------------------------------- */

describe('contentHash stability', () => {
  it('is a lowercase hex sha256 of the canonical form', () => {
    expect(contentHash(contract)).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash(contract)).toBe(sha256Hex(canonicalize(contract)));
  });

  it('ignores the order of sources, criteria, and declared areas', () => {
    const reorderedCollections: IntentContract = {
      ...contract,
      intentSources: reversed(contract.intentSources),
      acceptanceCriteria: reversed(contract.acceptanceCriteria),
      declaredAreas: [
        contract.declaredAreas[2]!,
        contract.declaredAreas[0]!,
        contract.declaredAreas[1]!,
      ],
    };

    expect(contentHash(reorderedCollections)).toBe(contentHash(contract));
  });

  it('ignores the order of dependencies, goals, and prior decision records', () => {
    const reorderedSets: IntentContract = {
      ...contract,
      dependencies: reversed(contract.dependencies),
      goals: reversed(contract.goals),
      priorDecisionRecordIds: reversed(contract.priorDecisionRecordIds),
    };

    expect(contentHash(reorderedSets)).toBe(contentHash(contract));
  });

  it('ignores version, stored content hash, assembly instant, and amending user', () => {
    const rebookkept: IntentContract = {
      ...contract,
      version: contract.version + 11,
      contentHash: 'a'.repeat(64),
      assembledAt: '2027-12-31T23:59:59.000Z',
      amendedBy: 'account-99',
    };

    expect(contentHash(rebookkept)).toBe(contentHash(contract));
  });

  it('ignores per-source retrieval instants, so re-reading an unchanged work item is free', () => {
    const reRetrieved: IntentContract = {
      ...contract,
      intentSources: contract.intentSources.map((source) => ({
        ...source,
        retrievedAt: '2026-06-15T08:30:00.000Z',
      })),
    };

    expect(contentHash(reRetrieved)).toBe(contentHash(contract));
  });

  it('agrees with itself across repeated calls', () => {
    expect(contentHash(contract)).toBe(contentHash({ ...contract }));
  });
});

/* -------------------------------------------------------------------------- */
/* contentHash: sensitivity                                                   */
/* -------------------------------------------------------------------------- */

describe('contentHash sensitivity', () => {
  const baseline = contentHash(contract);

  it('changes when a criterion is edited, added, or removed', () => {
    const edited = contentHash({
      ...contract,
      acceptanceCriteria: [
        { ...contract.acceptanceCriteria[0]!, text: 'Requests above the limit receive 503' },
        contract.acceptanceCriteria[1]!,
      ],
    });
    const added = contentHash({
      ...contract,
      acceptanceCriteria: [
        ...contract.acceptanceCriteria,
        { id: 'AC-3', text: 'Limit breaches are logged', sourceRef: ISSUE_REF },
      ],
    });
    const removed = contentHash({
      ...contract,
      acceptanceCriteria: [contract.acceptanceCriteria[0]!],
    });

    expect(new Set([baseline, edited, added, removed]).size).toBe(4);
  });

  it('changes when a declared area changes kind or value', () => {
    const rekinded = contentHash({
      ...contract,
      declaredAreas: [
        { kind: 'SERVICE', value: 'src/gateway/**', sourceRef: ISSUE_REF },
        ...contract.declaredAreas.slice(1),
      ],
    });
    const widened = contentHash({
      ...contract,
      declaredAreas: [
        { kind: 'PATH_GLOB', value: 'src/**', sourceRef: ISSUE_REF },
        ...contract.declaredAreas.slice(1),
      ],
    });

    expect(new Set([baseline, rekinded, widened]).size).toBe(3);
  });

  it('changes when a criterion or area is relinked to a different source', () => {
    const relinked = contentHash({
      ...contract,
      acceptanceCriteria: [
        { ...contract.acceptanceCriteria[0]!, sourceRef: PAGE_REF },
        contract.acceptanceCriteria[1]!,
      ],
    });

    expect(relinked).not.toBe(baseline);
  });

  it('changes when context completeness changes, even with the same data retrieved', () => {
    const partial = contentHash({
      ...contract,
      contextCompleteness: completeness({
        GOALS: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
      }),
    });
    const otherReason = contentHash({
      ...contract,
      contextCompleteness: completeness({
        GOALS: { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' },
      }),
    });

    expect(new Set([baseline, partial, otherReason]).size).toBe(3);
  });

  it('changes when the work item, status, owning team, goals, or dependencies change', () => {
    const hashes = [
      baseline,
      contentHash({ ...contract, workItemKey: 'ENG-43' }),
      contentHash({ ...contract, status: 'INSUFFICIENT_INTENT' }),
      contentHash({ ...contract, owningTeamAri: 'ari:cloud:teams::team/core' }),
      contentHash({ ...contract, owningTeamAri: undefined }),
      contentHash({ ...contract, goals: [contract.goals[0]!] }),
      contentHash({ ...contract, dependencies: [] }),
      contentHash({ ...contract, priorDecisionRecordIds: ['dr-9'] }),
      contentHash({
        ...contract,
        intentSources: [
          { ...contract.intentSources[0]!, title: 'Add adaptive rate limiting' },
          contract.intentSources[1]!,
        ],
      }),
    ];

    expect(new Set(hashes).size).toBe(hashes.length);
  });
});

/* -------------------------------------------------------------------------- */
/* withContentHash                                                            */
/* -------------------------------------------------------------------------- */

describe('withContentHash', () => {
  it('stamps a contract with a hash that matches its own content', () => {
    const stamped = withContentHash(contract);

    expect(stamped.contentHash).toBe(contentHash(contract));
    expect(contentHash(stamped)).toBe(stamped.contentHash);
  });

  it('is idempotent and leaves the input untouched', () => {
    const once = withContentHash(contract);

    expect(withContentHash(once)).toEqual(once);
    expect(contract.contentHash).toBe('stored-hash-not-recomputed');
  });
});

/* -------------------------------------------------------------------------- */
/* serialize / deserialize                                                    */
/* -------------------------------------------------------------------------- */

describe('serializeContract / deserializeContract', () => {
  it('round-trips to an equivalent contract with an identical content hash (Req 2.6)', () => {
    const restored = deserializeContract(serializeContract(contract));

    expect(restored).toEqual(contract);
    expect(restored.contentHash).toBe(contract.contentHash);
    expect(contentHash(restored)).toBe(contentHash(contract));
    expect(canonicalize(restored)).toBe(canonicalize(contract));
  });

  it('round-trips a contract carrying every optional field', () => {
    const full: IntentContract = { ...contract, amendedBy: 'account-7' };
    const restored = deserializeContract(serializeContract(full));

    expect(restored).toEqual(full);
    expect(restored.amendedBy).toBe('account-7');
  });

  it('round-trips a contract with no optional fields and empty collections', () => {
    const minimal: IntentContract = {
      workItemKey: 'ENG-1',
      version: 1,
      contentHash: 'b'.repeat(64),
      status: 'INSUFFICIENT_INTENT',
      intentSources: [],
      acceptanceCriteria: [],
      declaredAreas: [],
      dependencies: [],
      goals: [],
      priorDecisionRecordIds: [],
      contextCompleteness: completeness({
        PARENT_EPIC: { state: 'EMPTY', reason: null },
        DEPENDENCIES: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      }),
      assembledAt: '2026-02-01T10:00:02.000Z',
    };
    const restored = deserializeContract(serializeContract(minimal));

    expect(restored).toEqual(minimal);
    expect(restored.owningTeamAri).toBeUndefined();
    expect(restored.amendedBy).toBeUndefined();
    expect(contentHash(restored)).toBe(contentHash(minimal));
  });

  it('serializes the same contract to the same bytes regardless of field order', () => {
    const shuffled: IntentContract = {
      assembledAt: contract.assembledAt,
      version: contract.version,
      workItemKey: contract.workItemKey,
      contentHash: contract.contentHash,
      contextCompleteness: contract.contextCompleteness,
      status: contract.status,
      goals: contract.goals,
      dependencies: contract.dependencies,
      owningTeamAri: contract.owningTeamAri,
      priorDecisionRecordIds: contract.priorDecisionRecordIds,
      declaredAreas: contract.declaredAreas,
      acceptanceCriteria: contract.acceptanceCriteria,
      intentSources: contract.intentSources,
    };

    expect(serializeContract(shuffled)).toBe(serializeContract(contract));
  });

  it('keeps the stored collection order, unlike the canonical form', () => {
    const restored = deserializeContract(serializeContract(contract));

    expect(restored.priorDecisionRecordIds).toEqual(['dr-9', 'dr-2']);
    expect(restored.intentSources.map((source) => source.ref)).toEqual([ISSUE_REF, PAGE_REF]);
    expect(canonicalize(contract)).toContain('"dr-2","dr-9"');
  });

  it('drops unrecognized fields rather than carrying them along', () => {
    const polluted = JSON.stringify({ ...contract, injected: 'surprise', __proto__: { x: 1 } });

    expect(deserializeContract(polluted)).toEqual(contract);
  });

  it('rejects a document that is not valid JSON', () => {
    expect(() => deserializeContract('{ not json')).toThrow(/not valid JSON/);
    expect(() => deserializeContract('')).toThrow(/non-empty JSON string/);
    expect(() => deserializeContract('"a string"')).toThrow(/document must be an object/);
  });

  it('rejects a missing or mistyped field, naming the path', () => {
    const { workItemKey: _dropped, ...withoutKey } = contract;

    expect(() => deserializeContract(JSON.stringify(withoutKey))).toThrow(
      /workItemKey must be a string/,
    );
    expect(() => deserializeContract(JSON.stringify({ ...contract, version: '3' }))).toThrow(
      /version must be a finite number/,
    );
    expect(() => deserializeContract(JSON.stringify({ ...contract, goals: {} }))).toThrow(
      /goals must be an array/,
    );
    expect(() =>
      deserializeContract(
        JSON.stringify({
          ...contract,
          acceptanceCriteria: [{ id: 'AC-1', text: 'x' }],
        }),
      ),
    ).toThrow(/acceptanceCriteria\[0\]\.sourceRef must be a string/);
  });

  it('rejects a value outside a declared union', () => {
    expect(() => deserializeContract(JSON.stringify({ ...contract, status: 'MAYBE' }))).toThrow(
      /status must be one of OK \| INSUFFICIENT_INTENT/,
    );
    expect(() =>
      deserializeContract(
        JSON.stringify({
          ...contract,
          declaredAreas: [{ kind: 'REGEX', value: 'x', sourceRef: ISSUE_REF }],
        }),
      ),
    ).toThrow(/declaredAreas\[0\]\.kind must be one of/);
  });

  it('rejects a completeness report missing a category, rather than inventing a state', () => {
    const { GOALS: _dropped, ...categories } = contract.contextCompleteness.categories;
    const document = JSON.stringify({
      ...contract,
      contextCompleteness: { categories, partial: false },
    });

    expect(() => deserializeContract(document)).toThrow(
      /contextCompleteness\.categories\.GOALS must be an object/,
    );
  });
});

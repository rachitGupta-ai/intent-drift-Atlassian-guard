/**
 * Unit tests for Policy_Rule and Protected_Area matching (Req 10.2, 10.3, 10.8).
 *
 * The matcher reads a Change_Set and a rule set, so the tests build both directly from the small
 * set of fields that reach the matching: changed paths, authorship, source, and the derived risk
 * markers. The glob dialect itself is pinned by `src/core/scoring/scope.test.ts`; what is checked
 * here is which rule matched, in which order, and what happens to a pattern the matcher cannot
 * read.
 *
 * Property tests for the hard rules forcing BLOCK (Property 11) belong to the decision chain,
 * task 6.4. The determinism and strictness cases here are worked examples of the same invariants,
 * pinned so a regression shows up without waiting for the generators.
 */
import { describe, expect, it } from 'vitest';
import {
  IMPLICIT_PROTECTED_GLOBS,
  denyMatch,
  matchPolicyRules,
  matchProtectedAreas,
  matchedRuleIds,
  projectKeyOf,
  protectedAreaHit,
  requiresApproval,
} from './policy';
import { normalize } from './changeSet';
import type { ChangeSet, PolicyRule } from './types';

/** A Change_Set with the boilerplate filled in; every test overrides only what it is about. */
const change = (overrides: Partial<ChangeSet> = {}): ChangeSet =>
  normalize({
    workItemKey: 'IDG-14',
    changedPaths: ['src/payments/refund.ts'],
    diffSummary: 'adjust the refund calculation',
    commitMessages: ['IDG-14 adjust refund rounding'],
    authorAccountId: 'acc-human',
    authorshipType: 'HUMAN',
    source: 'PULL_REQUEST',
    ...overrides,
  });

/** A Policy_Rule with the boilerplate filled in. */
const rule = (overrides: Partial<PolicyRule> = {}): PolicyRule => ({
  id: 'rule-1',
  pattern: 'src/payments/**',
  action: 'DENY',
  ...overrides,
});

describe('matchPolicyRules — path patterns', () => {
  it('matches a DENY rule against a changed path and names the rule (Req 10.3)', () => {
    const result = matchPolicyRules(
      change({ changedPaths: ['infra/terraform/main.tf', 'src/payments/refund.ts'] }),
      [rule({ id: 'no-infra', pattern: 'infra/**', action: 'DENY' })],
    );

    expect(result.matches).toEqual([
      {
        ruleId: 'no-infra',
        action: 'DENY',
        pattern: 'infra/**',
        target: 'PATH',
        matchedValues: ['infra/terraform/main.tf'],
      },
    ]);
    expect(result.faults).toEqual([]);
    expect(denyMatch(result.matches)?.ruleId).toBe('no-infra');
    expect(matchedRuleIds(result.matches)).toEqual(['no-infra']);
  });

  it('does not match a rule whose pattern names paths the change does not touch', () => {
    const result = matchPolicyRules(change({ changedPaths: ['src/checkout/cart.ts'] }), [
      rule({ id: 'payments-only', pattern: 'src/payments/**' }),
    ]);

    expect(result.matches).toEqual([]);
    expect(result.faults).toEqual([]);
    expect(denyMatch(result.matches)).toBeNull();
    expect(requiresApproval(result.matches)).toBe(false);
  });

  it('matches the normalized form of a path, so an un-normalized draft matches alike (Req 4.6)', () => {
    const messy = matchPolicyRules(
      { changedPaths: ['./src//payments/refund.ts', 'src\\payments\\api.ts'] } as ChangeSet,
      [rule({ pattern: 'src/payments/**' })],
    );

    expect(messy.matches[0]?.matchedValues).toEqual([
      'src/payments/api.ts',
      'src/payments/refund.ts',
    ]);
  });

  it('reports every matching rule, most restrictive first', () => {
    const result = matchPolicyRules(change({ changedPaths: ['src/payments/refund.ts'] }), [
      rule({ id: 'b-allow', action: 'ALLOW' }),
      rule({ id: 'a-approval', action: 'REQUIRE_APPROVAL' }),
      rule({ id: 'c-deny', action: 'DENY' }),
    ]);

    expect(matchedRuleIds(result.matches)).toEqual(['c-deny', 'a-approval', 'b-allow']);
    expect(requiresApproval(result.matches)).toBe(true);
  });

  it('names the lowest rule id when several DENY rules match', () => {
    const result = matchPolicyRules(change(), [
      rule({ id: 'zz-deny' }),
      rule({ id: 'aa-deny' }),
      rule({ id: 'mm-deny' }),
    ]);

    expect(denyMatch(result.matches)?.ruleId).toBe('aa-deny');
  });

  it('keeps the more restrictive reading of two entries sharing a rule id', () => {
    const result = matchPolicyRules(change(), [
      rule({ id: 'dup', action: 'ALLOW' }),
      rule({ id: 'dup', action: 'DENY' }),
    ]);

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.action).toBe('DENY');
  });

  it('matches nothing when the change lists no paths', () => {
    expect(matchPolicyRules(change({ changedPaths: [] }), [rule({ pattern: '**' })]).matches).toEqual(
      [],
    );
  });

  it('tolerates a missing rule set', () => {
    for (const rules of [undefined, null, []]) {
      expect(matchPolicyRules(change(), rules)).toEqual({ matches: [], faults: [] });
    }
  });
});

describe('matchPolicyRules — change attributes', () => {
  it('matches an attribute pattern against an enum-valued change attribute', () => {
    const result = matchPolicyRules(
      change({ authorshipType: 'AGENT', agentOperator: 'acc-operator' }),
      [rule({ id: 'agent-rule', pattern: '@authorship/AGENT', action: 'REQUIRE_APPROVAL' })],
    );

    expect(result.matches).toEqual([
      {
        ruleId: 'agent-rule',
        action: 'REQUIRE_APPROVAL',
        pattern: '@authorship/AGENT',
        target: 'ATTRIBUTE',
        attribute: 'authorship',
        matchedValues: ['AGENT'],
      },
    ]);
    expect(requiresApproval(result.matches)).toBe(true);
  });

  it('does not match an attribute whose value differs', () => {
    expect(
      matchPolicyRules(change({ authorshipType: 'HUMAN' }), [
        rule({ pattern: '@authorship/AGENT' }),
      ]).matches,
    ).toEqual([]);
  });

  it('matches detected risk markers, including with a value wildcard (Req 8.3)', () => {
    const risky = change({
      changedPaths: ['.github/workflows/deploy.yml', 'package.json'],
      authorshipType: 'AGENT',
      agentOperator: 'acc-operator',
    });

    expect(
      matchPolicyRules(risky, [rule({ pattern: '@risk/CICD_CONFIG' })]).matches[0]?.matchedValues,
    ).toEqual(['CICD_CONFIG']);
    expect(matchPolicyRules(risky, [rule({ pattern: '@risk/*' })]).matches[0]?.matchedValues).toEqual(
      ['CICD_CONFIG', 'DEPENDENCY_MANIFEST'],
    );
    // A change with no marker has no value for the attribute to match.
    expect(matchPolicyRules(change(), [rule({ pattern: '@risk/*' })]).matches).toEqual([]);
  });

  it('accepts caller-supplied risk markers instead of recomputing them', () => {
    const result = matchPolicyRules(change(), [rule({ pattern: '@risk/TEST_DELETION' })], {
      riskMarkers: ['TEST_DELETION'],
    });

    expect(result.matches[0]?.matchedValues).toEqual(['TEST_DELETION']);
  });

  it('matches attribute names and values case-insensitively', () => {
    const result = matchPolicyRules(change({ source: 'PREFLIGHT', prRef: undefined }), [
      rule({ pattern: '@Source/preflight' }),
    ]);

    expect(result.matches[0]?.attribute).toBe('source');
    expect(result.matches[0]?.matchedValues).toEqual(['PREFLIGHT']);
  });

  it('matches the operator attribute as RESOLVED or UNRESOLVED (Req 4.4)', () => {
    const unresolved = change({ authorshipType: 'AGENT', agentOperator: 'UNRESOLVED' });
    const resolved = change({ authorshipType: 'AGENT', agentOperator: 'acc-operator' });

    expect(
      matchPolicyRules(unresolved, [rule({ pattern: '@operator/UNRESOLVED' })]).matches,
    ).toHaveLength(1);
    expect(
      matchPolicyRules(resolved, [rule({ pattern: '@operator/UNRESOLVED' })]).matches,
    ).toEqual([]);
    expect(matchPolicyRules(resolved, [rule({ pattern: '@operator/RESOLVED' })]).matches).toHaveLength(
      1,
    );
    // A HUMAN change has no operator at all, so neither value matches.
    expect(matchPolicyRules(change(), [rule({ pattern: '@operator/*' })]).matches).toEqual([]);
  });
});

describe('matchPolicyRules — scope', () => {
  it('matches a project-scoped rule only inside that project', () => {
    const scoped = [rule({ id: 'idg-only', scope: { projectKey: 'IDG' } })];

    expect(matchPolicyRules(change({ workItemKey: 'IDG-14' }), scoped).matches).toHaveLength(1);
    // Project keys are upper-case; a lower-case rule means the same project.
    expect(
      matchPolicyRules(change({ workItemKey: 'idg-14' }), [
        rule({ scope: { projectKey: 'idg' } }),
      ]).matches,
    ).toHaveLength(1);
    expect(matchPolicyRules(change({ workItemKey: 'OPS-3' }), scoped).matches).toEqual([]);
  });

  it('does not match a project-scoped rule when the change references no work item (Req 4.5)', () => {
    expect(
      matchPolicyRules(change({ workItemKey: undefined }), [
        rule({ scope: { projectKey: 'IDG' } }),
      ]).matches,
    ).toEqual([]);
  });

  it('prefers an explicitly supplied project key over the work item prefix', () => {
    expect(
      matchPolicyRules(change({ workItemKey: 'IDG-14' }), [rule({ scope: { projectKey: 'OPS' } })], {
        projectKey: 'OPS',
      }).matches,
    ).toHaveLength(1);
  });

  it('matches an authorship-scoped rule only for that Authorship_Type', () => {
    const scoped = [rule({ scope: { authorshipType: 'AGENT' } })];

    expect(
      matchPolicyRules(change({ authorshipType: 'AGENT', agentOperator: 'acc-op' }), scoped).matches,
    ).toHaveLength(1);
    expect(matchPolicyRules(change({ authorshipType: 'HUMAN' }), scoped).matches).toEqual([]);
  });

  it('requires both halves of a two-part scope to hold', () => {
    const scoped = [rule({ scope: { projectKey: 'IDG', authorshipType: 'AGENT' } })];

    expect(
      matchPolicyRules(
        change({ workItemKey: 'IDG-14', authorshipType: 'AGENT', agentOperator: 'acc-op' }),
        scoped,
      ).matches,
    ).toHaveLength(1);
    expect(
      matchPolicyRules(change({ workItemKey: 'OPS-1', authorshipType: 'AGENT' }), scoped).matches,
    ).toEqual([]);
    expect(
      matchPolicyRules(change({ workItemKey: 'IDG-14', authorshipType: 'HUMAN' }), scoped).matches,
    ).toEqual([]);
  });

  it('derives the project key from a work item key', () => {
    expect(projectKeyOf('IDG-14')).toBe('IDG');
    expect(projectKeyOf('my-proj-204')).toBe('MY-PROJ');
    expect(projectKeyOf('IDG')).toBe('IDG');
    expect(projectKeyOf('  ')).toBeNull();
    expect(projectKeyOf(undefined)).toBeNull();
  });
});

describe('matchPolicyRules — strictness about patterns it cannot read', () => {
  it('reports an invalid rule as a fault and matches nothing (Req 9.3)', () => {
    const faulty: PolicyRule[] = [
      rule({ id: 'blank-pattern', pattern: '   ' }),
      rule({ id: 'traversal', pattern: '../../etc/**' }),
      rule({ id: 'unbalanced', pattern: 'src/{core/**' }),
      rule({ id: 'bad-action', action: 'SHRUG' as never }),
      rule({ id: '', pattern: 'src/payments/**' }),
    ];

    const result = matchPolicyRules(change(), faulty);

    expect(result.matches).toEqual([]);
    expect(result.faults.map((entry) => entry.reason)).toEqual(Array(5).fill('INVALID_RULE'));
    // The rule whose pattern would otherwise have matched is still only a fault.
    expect(result.faults.map((entry) => entry.ruleId).sort()).toEqual([
      '',
      'bad-action',
      'blank-pattern',
      'traversal',
      'unbalanced',
    ]);
    expect(result.faults.every((entry) => entry.message.length > 0)).toBe(true);
  });

  it('rejects a negated pattern rather than matching a literal ! path', () => {
    const result = matchPolicyRules(change({ changedPaths: ['!src/payments/refund.ts'] }), [
      rule({ id: 'negated', pattern: '!src/**' }),
    ]);

    expect(result.matches).toEqual([]);
    expect(result.faults).toEqual([
      {
        ruleId: 'negated',
        pattern: '!src/**',
        reason: 'UNSUPPORTED_NEGATION',
        message: expect.stringContaining('may not start with !'),
      },
    ]);
  });

  it('rejects an unknown or malformed attribute pattern instead of falling back to paths', () => {
    const result = matchPolicyRules(change({ changedPaths: ['@repository/payments'] }), [
      rule({ id: 'unknown-attr', pattern: '@repository/payments' }),
      rule({ id: 'no-value', pattern: '@authorship' }),
      rule({ id: 'no-name', pattern: '@/AGENT' }),
      rule({ id: 'empty-value', pattern: '@authorship/' }),
    ]);

    expect(result.matches).toEqual([]);
    expect(result.faults.map((entry) => [entry.ruleId, entry.reason])).toEqual([
      ['empty-value', 'MALFORMED_ATTRIBUTE_PATTERN'],
      ['no-name', 'MALFORMED_ATTRIBUTE_PATTERN'],
      ['no-value', 'MALFORMED_ATTRIBUTE_PATTERN'],
      ['unknown-attr', 'UNKNOWN_ATTRIBUTE'],
    ]);
  });

  it('treats a glob that compiles to nothing as a non-match, never as a match', () => {
    const result = matchPolicyRules(change({ changedPaths: ['src/m/api.ts'] }), [
      rule({ pattern: 'src/[z-a]/api.ts' }),
    ]);

    expect(result.matches).toEqual([]);
  });

  it('never lets a faulted rule reach the decision chain as an authorization', () => {
    const result = matchPolicyRules(change(), [
      rule({ id: 'broken-allow', pattern: '!**', action: 'ALLOW' }),
      rule({ id: 'broken-deny', pattern: '@nope/x', action: 'DENY' }),
    ]);

    expect(matchedRuleIds(result.matches)).toEqual([]);
    expect(denyMatch(result.matches)).toBeNull();
    expect(requiresApproval(result.matches)).toBe(false);
    expect(result.faults).toHaveLength(2);
  });
});

describe('matchPolicyRules — determinism', () => {
  it('is independent of the order the rules are stored in (Req 8.5)', () => {
    const rules = [
      rule({ id: 'deny-infra', pattern: 'infra/**', action: 'DENY' }),
      rule({ id: 'approve-agent', pattern: '@authorship/AGENT', action: 'REQUIRE_APPROVAL' }),
      rule({ id: 'allow-docs', pattern: 'docs/**', action: 'ALLOW' }),
      rule({ id: 'risk-ci', pattern: '@risk/CICD_CONFIG', action: 'DENY' }),
      rule({ id: 'broken', pattern: '!src/**', action: 'DENY' }),
    ];
    const subject = change({
      changedPaths: ['infra/main.tf', 'docs/readme.md', '.github/workflows/deploy.yml'],
      authorshipType: 'AGENT',
      agentOperator: 'acc-operator',
    });
    const baseline = matchPolicyRules(subject, rules);

    for (let shift = 1; shift < rules.length; shift += 1) {
      const rotated = [...rules.slice(shift), ...rules.slice(0, shift)];
      expect(matchPolicyRules(subject, rotated)).toEqual(baseline);
    }
    expect(matchPolicyRules(subject, [...rules].reverse())).toEqual(baseline);

    expect(matchedRuleIds(baseline.matches)).toEqual([
      'deny-infra',
      'risk-ci',
      'approve-agent',
      'allow-docs',
    ]);
    expect(baseline.faults.map((entry) => entry.ruleId)).toEqual(['broken']);
  });

  it('is independent of the order of changed paths, evidence lists included (Req 5.4)', () => {
    const paths = ['infra/main.tf', 'src/payments/refund.ts', 'infra/dns.tf', 'docs/readme.md'];
    const rules = [rule({ id: 'deny-infra', pattern: 'infra/**' })];
    const baseline = matchPolicyRules(change({ changedPaths: paths }), rules);

    for (let shift = 1; shift < paths.length; shift += 1) {
      const rotated = [...paths.slice(shift), ...paths.slice(0, shift)];
      expect(matchPolicyRules(change({ changedPaths: rotated }), rules)).toEqual(baseline);
    }
    expect(baseline.matches[0]?.matchedValues).toEqual(['infra/dns.tf', 'infra/main.tf']);
  });

  it('returns the same result for repeated calls on the same inputs', () => {
    const subject = change({ changedPaths: ['src/payments/refund.ts', 'package.json'] });
    const rules = [rule({ id: 'deps', pattern: '@risk/DEPENDENCY_MANIFEST' }), rule()];

    expect(matchPolicyRules(subject, rules)).toEqual(matchPolicyRules(subject, rules));
  });
});

describe('matchProtectedAreas', () => {
  it('hits on an admin-defined protected glob and reports the evidence (Req 10.2)', () => {
    const result = matchProtectedAreas(
      change({ changedPaths: ['src/payments/refund.ts', 'infra/prod/cluster.tf'] }),
      [{ globs: ['infra/prod/**'] }],
    );

    expect(result).toEqual({
      hit: true,
      matchedPaths: ['infra/prod/cluster.tf'],
      matchedGlobs: ['infra/prod/**'],
    });
    expect(protectedAreaHit(change({ changedPaths: ['infra/prod/cluster.tf'] }), [
      { globs: ['infra/prod/**'] },
    ])).toBe(true);
  });

  it('does not hit when no changed path is protected', () => {
    const result = matchProtectedAreas(change({ changedPaths: ['src/payments/refund.ts'] }), [
      { globs: ['infra/prod/**'] },
    ]);

    expect(result.hit).toBe(false);
    expect(result.matchedPaths).toEqual([]);
    expect(result.matchedGlobs).toEqual([]);
  });

  it('protects the app manifest and committed Intent_Contracts with no configuration (Req 10.2)', () => {
    const implicit = [
      'manifest.yml',
      'apps/guard/manifest.yaml',
      '.idg/policies.yml',
      'tools/.intent-drift-guard/config.json',
      'drift-policy.yml',
      'intent-contract.yml',
      'docs/intent-contracts/IDG-14.json',
    ];

    for (const path of implicit) {
      expect(protectedAreaHit({ changedPaths: [path] })).toBe(true);
    }
    expect(protectedAreaHit({ changedPaths: ['src/payments/refund.ts'] })).toBe(false);
    expect(IMPLICIT_PROTECTED_GLOBS.length).toBeGreaterThan(0);
  });

  it('ignores a !-prefixed glob rather than honouring it as an exemption (Req 10.2)', () => {
    const result = matchProtectedAreas({ changedPaths: ['manifest.yml'] }, [
      { globs: ['!manifest.yml', '!**'] },
    ]);

    // The exemption neither shrinks the implicit protection nor matches a literal `!` path.
    expect(result.hit).toBe(true);
    expect(result.matchedGlobs).toEqual(['manifest.yml']);
  });

  it('does not hit when the change lists no paths', () => {
    for (const changedPaths of [[], undefined, null]) {
      expect(protectedAreaHit({ changedPaths }, [{ globs: ['**'] }])).toBe(false);
    }
  });

  it('accepts a single area, a list, or nothing, and tolerates damaged entries', () => {
    const touched = { changedPaths: ['infra/prod/cluster.tf'] };

    expect(protectedAreaHit(touched, { globs: ['infra/**'] })).toBe(true);
    expect(protectedAreaHit(touched, [{ globs: ['infra/**'] }, { globs: [] }])).toBe(true);
    expect(protectedAreaHit(touched)).toBe(false);
    expect(protectedAreaHit(touched, null)).toBe(false);
    expect(protectedAreaHit(touched, [{ globs: ['  ', ''] }, {} as never])).toBe(false);
  });

  it('is independent of the order of globs and of changed paths', () => {
    const areas = [{ globs: ['infra/**', 'secrets/**'] }, { globs: ['.github/workflows/**'] }];
    const paths = ['infra/main.tf', 'src/a.ts', '.github/workflows/deploy.yml'];
    const baseline = matchProtectedAreas({ changedPaths: paths }, areas);

    expect(
      matchProtectedAreas({ changedPaths: [...paths].reverse() }, [...areas].reverse()),
    ).toEqual(baseline);
    expect(baseline.matchedPaths).toEqual(['.github/workflows/deploy.yml', 'infra/main.tf']);
    expect(baseline.matchedGlobs).toEqual(['.github/workflows/**', 'infra/**']);
  });
});

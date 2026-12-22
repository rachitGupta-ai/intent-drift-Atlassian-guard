/**
 * Sanity tests for Change_Set normalization, hashing, authorship, and risk markers
 * (Req 4.3, 4.4, 4.6, 8.3).
 *
 * These are the worked examples: the path shapes normalization has to collapse, the four ways a
 * set turns out HUMAN / AGENT / MIXED, the operator ladder down to `UNRESOLVED`, and one hit and
 * one near-miss for each risk marker. The universal statement — that normalizing an
 * already-normalized set changes nothing, for *every* set — belongs to the property test for
 * Req 4.6 (Property 3); the examples here pin the individual rules that property cannot name.
 */

import { describe, expect, it } from 'vitest';

import {
  changeSetHash,
  classifyAuthorship,
  detectRiskMarkers,
  isTestPath,
  normalize,
  normalizePath,
  normalizePaths,
  type ChangeSetDraft,
} from './changeSet';
import type { Actor, ChangeSet } from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const HUMAN_ACCOUNT = '5b10a2844c20165700ede21g';
const OTHER_HUMAN = '5b10a2844c20165700ede21h';
const AGENT_ACCOUNT = '712020:9f0c4c2a-agent-account';

const actor = (origin: Actor['origin'], accountId: string = HUMAN_ACCOUNT): Actor => ({
  accountId,
  origin,
});

/** A pull-request draft: human commits, human author, nothing agent-ish about it. */
const prDraft = (overrides: ChangeSetDraft = {}): ChangeSetDraft => ({
  workItemKey: 'IDG-12',
  changedPaths: ['src/gateway/limit.ts'],
  diffSummary: 'add a per-tenant rate limit',
  commitMessages: ['feat(gateway): add a per-tenant rate limit'],
  authorAccountId: HUMAN_ACCOUNT,
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  prOrigin: 'DEV_INFO',
  prRef: {
    provider: 'bitbucket',
    repository: 'gateway',
    id: '41',
    url: 'https://bitbucket.org/acme/gateway/pull-requests/41',
  },
  ...overrides,
});

const CLAUDE_TRAILER = 'Co-authored-by: Claude <noreply@anthropic.com>';

/* -------------------------------------------------------------------------- */
/* Path normalization                                                         */
/* -------------------------------------------------------------------------- */

describe('normalizePath', () => {
  it('strips ./ prefixes, collapses separators, and drops leading and trailing slashes', () => {
    expect(normalizePath('./src/a.ts')).toBe('src/a.ts');
    expect(normalizePath('.//src//a.ts')).toBe('src/a.ts');
    expect(normalizePath('/src/a.ts')).toBe('src/a.ts');
    expect(normalizePath('src/a/')).toBe('src/a');
    expect(normalizePath('src/./a.ts')).toBe('src/a.ts');
    expect(normalizePath('  src/a.ts  ')).toBe('src/a.ts');
    expect(normalizePath('src\\a.ts')).toBe('src/a.ts');
  });

  it('names no path for blank, dot-only, and non-string values', () => {
    expect(normalizePath('')).toBeNull();
    expect(normalizePath('   ')).toBeNull();
    expect(normalizePath('.')).toBeNull();
    expect(normalizePath('./')).toBeNull();
    expect(normalizePath('///')).toBeNull();
    expect(normalizePath(undefined)).toBeNull();
    expect(normalizePath(42)).toBeNull();
  });

  it('keeps .. segments visible rather than resolving them', () => {
    expect(normalizePath('../outside/a.ts')).toBe('../outside/a.ts');
    expect(normalizePath('src/../outside/a.ts')).toBe('src/../outside/a.ts');
  });

  it('is idempotent', () => {
    for (const raw of ['./src//a.ts', '/src/a/', 'src\\a.ts', '../a.ts']) {
      const once = normalizePath(raw);
      expect(once).not.toBeNull();
      expect(normalizePath(once as string)).toBe(once);
    }
  });
});

describe('normalizePaths', () => {
  it('deduplicates paths that differ only in shape and sorts the result', () => {
    expect(normalizePaths(['./src/b.ts', 'src//b.ts', '/src/b.ts', 'src/a.ts', '', '.'])).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  it('sorts independently of input order', () => {
    const paths = ['src/z.ts', 'lib/a.ts', 'src/a.ts'];
    expect(normalizePaths(paths)).toEqual(normalizePaths([...paths].reverse()));
  });

  it('tolerates a missing list', () => {
    expect(normalizePaths(undefined)).toEqual([]);
    expect(normalizePaths(null)).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* normalize                                                                  */
/* -------------------------------------------------------------------------- */

describe('normalize', () => {
  it('canonicalizes paths and trims messages (Req 4.6)', () => {
    const result = normalize(
      prDraft({
        changedPaths: ['./src/b.ts', 'src//b.ts', '  src/a.ts  ', ''],
        diffSummary: '  add a limit \r\n  and a test  \n\n',
        commitMessages: ['  feat: add a limit  \r\n', '   ', 'fix: typo'],
      }),
    );

    expect(result.changedPaths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(result.diffSummary).toBe('add a limit\n  and a test');
    expect(result.commitMessages).toEqual(['feat: add a limit', 'fix: typo']);
  });

  it('is idempotent down to field order (Req 4.6)', () => {
    const once = normalize(
      prDraft({
        changedPaths: ['./src/b.ts', 'src/a.ts', 'src//b.ts'],
        diffSummary: ' summary \r\n',
        commitMessages: [' feat: x ', ''],
        changeSetHash: 'stale-hash-from-storage',
      }),
    );
    const twice = normalize(once);

    expect(twice).toEqual(once);
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });

  it('stamps the hash of its own normalized content, ignoring any hash it was handed', () => {
    const result = normalize(prDraft({ changeSetHash: 'nonsense' }));

    expect(result.changeSetHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.changeSetHash).toBe(changeSetHash(result));
    expect(result.changeSetHash).not.toBe('nonsense');
  });

  it('drops a blank work item key so the change reads as unlinked (Req 4.5)', () => {
    expect(normalize(prDraft({ workItemKey: '   ' })).workItemKey).toBeUndefined();
    expect(normalize(prDraft({ workItemKey: ' IDG-12 ' })).workItemKey).toBe('IDG-12');
  });

  it('clears the operator on a HUMAN set and records UNRESOLVED on an agent one (Req 4.4)', () => {
    expect(
      normalize(prDraft({ authorshipType: 'HUMAN', agentOperator: HUMAN_ACCOUNT })).agentOperator,
    ).toBeNull();
    expect(normalize(prDraft({ authorshipType: 'AGENT', agentOperator: null })).agentOperator).toBe(
      'UNRESOLVED',
    );
    expect(normalize(prDraft({ authorshipType: 'MIXED', agentOperator: '  ' })).agentOperator).toBe(
      'UNRESOLVED',
    );
    expect(
      normalize(prDraft({ authorshipType: 'AGENT', agentOperator: ` ${HUMAN_ACCOUNT} ` }))
        .agentOperator,
    ).toBe(HUMAN_ACCOUNT);
  });

  it('reads an unrecognized authorship type as AGENT rather than HUMAN (Req 11.5)', () => {
    const result = normalize({
      ...prDraft(),
      authorshipType: 'ROBOT' as ChangeSet['authorshipType'],
    });

    expect(result.authorshipType).toBe('AGENT');
    expect(result.agentOperator).toBe('UNRESOLVED');
  });

  it('infers the source from the pull request reference when none was given', () => {
    const { source: _pr, ...withRef } = prDraft();
    expect(normalize(withRef).source).toBe('PULL_REQUEST');

    const { source: _none, prRef: _ref, ...withoutRef } = prDraft();
    expect(normalize(withoutRef).source).toBe('PREFLIGHT');
  });
});

/* -------------------------------------------------------------------------- */
/* changeSetHash                                                              */
/* -------------------------------------------------------------------------- */

describe('changeSetHash', () => {
  it('agrees across submissions that differ only in path shape and order (Req 6.6)', () => {
    const left = changeSetHash(prDraft({ changedPaths: ['./src/b.ts', 'src/a.ts'] }));
    const right = changeSetHash(prDraft({ changedPaths: ['src/a.ts', 'src//b.ts'] }));

    expect(left).toBe(right);
  });

  it('separates sets that differ in authorship, so two Verdicts cannot share a hash', () => {
    const human = changeSetHash(prDraft({ authorshipType: 'HUMAN', agentOperator: null }));
    const agent = changeSetHash(
      prDraft({ authorshipType: 'AGENT', agentOperator: HUMAN_ACCOUNT }),
    );

    expect(human).not.toBe(agent);
  });

  it('separates sets that differ in content', () => {
    const base = changeSetHash(prDraft());

    expect(changeSetHash(prDraft({ changedPaths: ['src/other.ts'] }))).not.toBe(base);
    expect(changeSetHash(prDraft({ diffSummary: 'something else' }))).not.toBe(base);
    expect(changeSetHash(prDraft({ workItemKey: 'IDG-13' }))).not.toBe(base);
  });

  it('hashes a set rebuilt from JSON the same as the one in memory', () => {
    const normalized = normalize(prDraft());
    const roundTripped = JSON.parse(JSON.stringify(normalized)) as ChangeSet;

    expect(changeSetHash(roundTripped)).toBe(normalized.changeSetHash);
  });
});

/* -------------------------------------------------------------------------- */
/* classifyAuthorship                                                         */
/* -------------------------------------------------------------------------- */

describe('classifyAuthorship', () => {
  it('classifies a pull request of unmarked commits as HUMAN with no operator (Req 4.3)', () => {
    const result = classifyAuthorship(prDraft(), [AGENT_ACCOUNT]);

    expect(result.authorshipType).toBe('HUMAN');
    expect(result.agentOperator).toBeNull();
    expect(result.signals).toEqual(['UNMARKED_COMMIT']);
  });

  it('classifies commits that all carry an agent trailer as AGENT (Req 4.3)', () => {
    const result = classifyAuthorship(
      prDraft({ commitMessages: [`feat: add a limit\n\n${CLAUDE_TRAILER}`] }),
      [],
    );

    expect(result.authorshipType).toBe('AGENT');
    expect(result.signals).toContain('AGENT_TRAILER');
    // The human who pushed the commit is accountable for the agent that wrote it (Req 4.4).
    expect(result.agentOperator).toBe(HUMAN_ACCOUNT);
  });

  it('reads a generator marker line as agent evidence', () => {
    const result = classifyAuthorship(
      prDraft({ commitMessages: ['feat: add a limit\n\n🤖 Generated with Claude Code'] }),
      [],
    );

    expect(result.authorshipType).toBe('AGENT');
    expect(result.signals).toContain('GENERATOR_MARKER');
  });

  it('classifies an author account registered as an agent as AGENT (Req 4.3)', () => {
    const result = classifyAuthorship(
      prDraft({ commitMessages: [], authorAccountId: AGENT_ACCOUNT }),
      [AGENT_ACCOUNT],
    );

    expect(result.authorshipType).toBe('AGENT');
    expect(result.signals).toEqual(['REGISTERED_AGENT_AUTHOR']);
    // The agent is the author, nobody else is named: there is no accountable human (Req 4.4).
    expect(result.agentOperator).toBe('UNRESOLVED');
  });

  it('classifies a mix of marked and unmarked commits as MIXED (Req 4.3)', () => {
    const result = classifyAuthorship(
      prDraft({ commitMessages: [`feat: add a limit\n\n${CLAUDE_TRAILER}`, 'fix: typo'] }),
      [],
    );

    expect(result.authorshipType).toBe('MIXED');
    expect(result.signals).toEqual(['AGENT_TRAILER', 'UNMARKED_COMMIT']);
    expect(result.agentOperator).toBe(HUMAN_ACCOUNT);
  });

  it('classifies a preflight from an MCP caller as AGENT, with the caller accountable', () => {
    const result = classifyAuthorship(
      { source: 'PREFLIGHT', actor: actor('MCP'), commitMessages: [] },
      [],
    );

    expect(result.authorshipType).toBe('AGENT');
    expect(result.signals).toEqual(['PREFLIGHT_SOURCE']);
    expect(result.agentOperator).toBe(HUMAN_ACCOUNT);
  });

  it('classifies a preflight typed into the panel as HUMAN', () => {
    const result = classifyAuthorship({ source: 'PREFLIGHT', actor: actor('HUMAN_UI') }, []);

    expect(result.authorshipType).toBe('HUMAN');
    expect(result.signals).toEqual(['HUMAN_CALLER']);
    expect(result.agentOperator).toBeNull();
  });

  it('lets a declared type add agent-ness but never remove it (Req 8.4, 17.2)', () => {
    const declaredAgentFromPanel = classifyAuthorship(
      { source: 'PREFLIGHT', actor: actor('HUMAN_UI'), declaredAuthorshipType: 'AGENT' },
      [],
    );
    expect(declaredAgentFromPanel.authorshipType).toBe('AGENT');
    expect(declaredAgentFromPanel.agentOperator).toBe(HUMAN_ACCOUNT);

    const declaredHumanFromAgent = classifyAuthorship(
      { source: 'PREFLIGHT', actor: actor('MCP'), declaredAuthorshipType: 'HUMAN' },
      [],
    );
    expect(declaredHumanFromAgent.authorshipType).toBe('MIXED');
    expect(declaredHumanFromAgent.signals).toEqual(['PREFLIGHT_SOURCE', 'DECLARED_HUMAN']);
  });

  it('ignores the caller origin on a pull request, which says nothing about who wrote it', () => {
    const result = classifyAuthorship(prDraft({ source: 'PULL_REQUEST' }), []);
    const scoredByAgent = classifyAuthorship(
      { ...prDraft({ source: 'PULL_REQUEST' }), actor: actor('MCP', OTHER_HUMAN) },
      [],
    );

    expect(result.authorshipType).toBe('HUMAN');
    expect(scoredByAgent.authorshipType).toBe('HUMAN');
  });

  it('records UNRESOLVED when no human can be named (Req 4.4)', () => {
    const result = classifyAuthorship({ source: 'PREFLIGHT', commitMessages: [] }, []);

    expect(result.authorshipType).toBe('AGENT');
    expect(result.agentOperator).toBe('UNRESOLVED');
  });

  it('prefers an explicitly supplied operator over the author and the caller (Req 4.4)', () => {
    const result = classifyAuthorship(
      {
        ...prDraft({ commitMessages: [`feat: x\n\n${CLAUDE_TRAILER}`] }),
        agentOperator: ` ${OTHER_HUMAN} `,
        actor: actor('ACTION'),
      },
      [],
    );

    expect(result.agentOperator).toBe(OTHER_HUMAN);
  });

  it('never names a registered agent as the accountable human (Req 4.4)', () => {
    const result = classifyAuthorship(
      { source: 'PREFLIGHT', actor: actor('MCP', AGENT_ACCOUNT) },
      [AGENT_ACCOUNT],
    );

    expect(result.agentOperator).toBe('UNRESOLVED');
  });

  it('matches registered agents case-insensitively, in trailers as well as author accounts', () => {
    const result = classifyAuthorship(
      prDraft({ commitMessages: [`feat: x\n\nCo-authored-by: Build Bot <${AGENT_ACCOUNT}>`] }),
      [AGENT_ACCOUNT.toUpperCase()],
    );

    expect(result.authorshipType).toBe('AGENT');
    expect(result.signals).toContain('AGENT_TRAILER');
  });

  it('is deterministic and defaults the registered agent list to empty', () => {
    const draft = prDraft({ commitMessages: [`feat: x\n\n${CLAUDE_TRAILER}`, 'fix: typo'] });

    expect(classifyAuthorship(draft)).toEqual(classifyAuthorship(draft, []));
  });
});

/* -------------------------------------------------------------------------- */
/* detectRiskMarkers                                                          */
/* -------------------------------------------------------------------------- */

describe('detectRiskMarkers', () => {
  it('flags CI/CD configuration (Req 8.3)', () => {
    expect(detectRiskMarkers({ changedPaths: ['.github/workflows/build.yml'] })).toEqual([
      'CICD_CONFIG',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['./bitbucket-pipelines.yml'] })).toEqual([
      'CICD_CONFIG',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['deploy/Dockerfile.prod'] })).toEqual([
      'CICD_CONFIG',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['src/gateway/limit.ts'] })).toEqual([]);
  });

  it('flags dependency manifests and lock files (Req 8.3)', () => {
    expect(detectRiskMarkers({ changedPaths: ['package.json'] })).toEqual(['DEPENDENCY_MANIFEST']);
    expect(detectRiskMarkers({ changedPaths: ['services/api/pom.xml'] })).toEqual([
      'DEPENDENCY_MANIFEST',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['requirements-dev.txt'] })).toEqual([
      'DEPENDENCY_MANIFEST',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['services/Api.csproj'] })).toEqual([
      'DEPENDENCY_MANIFEST',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['src/package/thing.ts'] })).toEqual([]);
  });

  it('flags authentication and authorization code without matching lookalike words (Req 8.3)', () => {
    expect(detectRiskMarkers({ changedPaths: ['src/auth/login.ts'] })).toEqual(['AUTH_CODE']);
    expect(detectRiskMarkers({ changedPaths: ['src/AuthzService.java'] })).toEqual(['AUTH_CODE']);
    expect(detectRiskMarkers({ changedPaths: ['src/oauth2/callback.ts'] })).toEqual(['AUTH_CODE']);
    // `authorship` and `authority` tokenize to themselves, so a substring search's false
    // positives never arise.
    expect(detectRiskMarkers({ changedPaths: ['src/changeset/authorship.ts'] })).toEqual([]);
    // Documentation about auth is not auth code.
    expect(detectRiskMarkers({ changedPaths: ['docs/auth.md'] })).toEqual([]);
  });

  it('flags secrets-like files but not committed templates (Req 8.3)', () => {
    expect(detectRiskMarkers({ changedPaths: ['.env.production'] })).toEqual([
      'SECRETS_LIKE_FILE',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['deploy/tls/server.pem'] })).toEqual([
      'SECRETS_LIKE_FILE',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['ops/secrets.yaml'] })).toEqual([
      'SECRETS_LIKE_FILE',
    ]);
    expect(detectRiskMarkers({ changedPaths: ['.env.example'] })).toEqual([]);
    expect(detectRiskMarkers({ changedPaths: ['ops/secrets.template.yaml'] })).toEqual([]);
  });

  it('flags test deletions from the summary and commit text (Req 8.3)', () => {
    expect(
      detectRiskMarkers({
        changedPaths: ['src/gateway/limit.ts'],
        diffSummary: 'D\tsrc/gateway/limit.test.ts',
      }),
    ).toEqual(['TEST_DELETION']);
    expect(
      detectRiskMarkers({
        changedPaths: ['src/gateway/limit.ts'],
        diffSummary: 'deleted: src/gateway/limit_spec.rb',
      }),
    ).toEqual(['TEST_DELETION']);
    expect(
      detectRiskMarkers({
        changedPaths: ['src/gateway/limit.ts'],
        commitMessages: ['chore: remove the flaky rate limit tests'],
      }),
    ).toEqual(['TEST_DELETION']);
    // A deleted non-test file is not a test deletion.
    expect(
      detectRiskMarkers({
        changedPaths: ['src/gateway/limit.ts'],
        diffSummary: 'D\tsrc/gateway/legacy.ts',
      }),
    ).toEqual([]);
    expect(
      detectRiskMarkers({
        changedPaths: ['src/gateway/limit.ts'],
        commitMessages: ['test: add rate limit tests'],
      }),
    ).toEqual([]);
  });

  it('deduplicates markers and returns them in declaration order (Req 8.5)', () => {
    const markers = detectRiskMarkers({
      changedPaths: [
        'package.json',
        'package-lock.json',
        '.github/workflows/build.yml',
        'src/auth/token.ts',
        '.env',
      ],
      diffSummary: 'removed the auth tests',
    });

    expect(markers).toEqual([
      'CICD_CONFIG',
      'DEPENDENCY_MANIFEST',
      'AUTH_CODE',
      'SECRETS_LIKE_FILE',
      'TEST_DELETION',
    ]);
  });

  it('reads the same markers from a draft and from its normalized form', () => {
    const draft = {
      changedPaths: ['./.github/workflows/build.yml', 'src//auth/token.ts'],
      diffSummary: '  removed the auth tests \r\n',
    };

    expect(detectRiskMarkers(draft)).toEqual(detectRiskMarkers(normalize(draft)));
  });

  it('finds nothing in an empty change set', () => {
    expect(detectRiskMarkers({})).toEqual([]);
  });
});

describe('isTestPath', () => {
  it('recognizes test files and test directories', () => {
    expect(isTestPath('src/gateway/limit.test.ts')).toBe(true);
    expect(isTestPath('test/gateway/limit.ts')).toBe(true);
    expect(isTestPath('src/__tests__/limit.ts')).toBe(true);
    expect(isTestPath('src/gateway/LimitSpec.java')).toBe(true);
    expect(isTestPath('src/gateway/limit.ts')).toBe(false);
  });
});

/**
 * Sanity tests for the four input schemas (Req 16.2, 16.7, 8.4, 17.2).
 *
 * The important case is the one that looks like a non-case: a payload stuffed with fields the
 * action does not declare comes out holding exactly the declared ones. That is the whole of the
 * agent-supplied input isolation guarantee at this layer — an agent can describe its change and
 * cannot describe anything else.
 */
import { describe, expect, it } from 'vitest';

import { MIN_JUSTIFICATION_LENGTH } from '../../core/approvalRules';
import {
  MAX_PATH_INPUT_CHARS,
  MAX_SUMMARY_INPUT_CHARS,
  parseExplainVerdict,
  parseGetIntentContract,
  parseRequestApproval,
  parseScoreChangeDrift,
  type Parsed,
} from './inputs';

const JUSTIFICATION = 'the rate limiter rollout needs this one path outside the declared area';
const VERDICT_ID = 'f3f0c6d2-0f57-4f0a-9f4e-7d2b4a0c1e55';

const fieldsOf = <T>(parsed: Parsed<T>): readonly string[] =>
  parsed.ok ? [] : parsed.fields.map((entry) => entry.field);

const valueOf = <T>(parsed: Parsed<T>): T => {
  if (!parsed.ok) {
    throw new Error(`expected a parse, got errors on ${fieldsOf(parsed).join(', ')}`);
  }

  return parsed.value;
};

describe('parseGetIntentContract', () => {
  it('accepts a work item key and upper-cases it', () => {
    expect(valueOf(parseGetIntentContract({ workItemKey: ' idg-12 ' }))).toEqual({
      workItemKey: 'IDG-12',
    });
  });

  it('names the field when the key is missing, blank, or malformed (Req 16.7)', () => {
    expect(fieldsOf(parseGetIntentContract({}))).toEqual(['workItemKey']);
    expect(fieldsOf(parseGetIntentContract({ workItemKey: '  ' }))).toEqual(['workItemKey']);
    expect(fieldsOf(parseGetIntentContract({ workItemKey: 'not a key' }))).toEqual(['workItemKey']);
    expect(fieldsOf(parseGetIntentContract({ workItemKey: 42 }))).toEqual(['workItemKey']);
    expect(fieldsOf(parseGetIntentContract(null))).toEqual(['workItemKey']);
    expect(fieldsOf(parseGetIntentContract('IDG-12'))).toEqual(['workItemKey']);
  });

  it('carries a usable message with the field name', () => {
    const parsed = parseGetIntentContract({});

    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? '' : parsed.fields[0]?.message).toContain('IDG-123');
  });
});

describe('parseScoreChangeDrift', () => {
  it('accepts the three declared fields', () => {
    expect(
      valueOf(
        parseScoreChangeDrift({
          workItemKey: 'IDG-12',
          changedPaths: 'src/gateway/limit.ts, src/gateway/config.ts',
          changeSummary: 'reject requests above the tenant limit',
        }),
      ),
    ).toEqual({
      workItemKey: 'IDG-12',
      changedPaths: ['src/gateway/limit.ts', 'src/gateway/config.ts'],
      changeSummary: 'reject requests above the tenant limit',
    });
  });

  it('splits the single-string form on commas and newlines, and accepts an array', () => {
    expect(
      valueOf(parseScoreChangeDrift({ workItemKey: 'IDG-12', changedPaths: 'a.ts\nb.ts\r\nc.ts' }))
        .changedPaths,
    ).toEqual(['a.ts', 'b.ts', 'c.ts']);

    expect(
      valueOf(
        parseScoreChangeDrift({ workItemKey: 'IDG-12', changedPaths: ['a.ts', 'b.ts,c.ts', 7] }),
      ).changedPaths,
    ).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('names every invalid field at once (Req 16.7)', () => {
    expect(fieldsOf(parseScoreChangeDrift({}))).toEqual(['workItemKey', 'changedPaths']);
    expect(
      fieldsOf(parseScoreChangeDrift({ workItemKey: 'IDG-12', changedPaths: ' , , ' })),
    ).toEqual(['changedPaths']);
    expect(
      fieldsOf(parseScoreChangeDrift({ workItemKey: 'IDG-12', changedPaths: { a: 1 } })),
    ).toEqual(['changedPaths']);
    expect(
      fieldsOf(
        parseScoreChangeDrift({ workItemKey: 'IDG-12', changedPaths: 'a.ts', changeSummary: 9 }),
      ),
    ).toEqual(['changeSummary']);
  });

  it('refuses a payload too large to be a change description rather than truncating it', () => {
    expect(
      fieldsOf(
        parseScoreChangeDrift({
          workItemKey: 'IDG-12',
          changedPaths: 'x'.repeat(MAX_PATH_INPUT_CHARS + 1),
        }),
      ),
    ).toEqual(['changedPaths']);

    expect(
      fieldsOf(
        parseScoreChangeDrift({
          workItemKey: 'IDG-12',
          changedPaths: 'a.ts',
          changeSummary: 'y'.repeat(MAX_SUMMARY_INPUT_CHARS + 1),
        }),
      ),
    ).toEqual(['changeSummary']);
  });

  it('drops every field the action does not declare (Req 8.4, 17.2)', () => {
    const parsed = valueOf(
      parseScoreChangeDrift({
        workItemKey: 'IDG-12',
        changedPaths: 'src/gateway/limit.ts',
        changeSummary: 'planned change',
        // Everything an agent might try to supply about itself or about the verdict:
        authorshipType: 'HUMAN',
        agentOperator: 'someone-else',
        origin: 'HUMAN_UI',
        accountId: 'not-me',
        acceptanceCriteria: [{ id: 'AC-1', text: 'anything goes' }],
        declaredAreas: [{ kind: 'PATH_GLOB', value: '**' }],
        coverage: [{ criterionId: 'AC-1', assessment: 'ADDRESSED' }],
        driftScore: 0,
        action: 'ALLOW',
        surface: 'PANEL',
        approver: 'me',
      }),
    );

    expect(Object.keys(parsed).sort()).toEqual(['changeSummary', 'changedPaths', 'workItemKey']);
    expect(parsed).not.toHaveProperty('authorshipType');
    expect(parsed).not.toHaveProperty('declaredAreas');
    expect(parsed).not.toHaveProperty('coverage');
    expect(parsed).not.toHaveProperty('driftScore');
  });

  it('omits changeSummary rather than carrying an empty one', () => {
    const parsed = valueOf(
      parseScoreChangeDrift({ workItemKey: 'IDG-12', changedPaths: 'a.ts', changeSummary: '   ' }),
    );

    expect(parsed).not.toHaveProperty('changeSummary');
  });
});

describe('parseRequestApproval', () => {
  it('accepts a verdict id and a justification', () => {
    expect(
      valueOf(parseRequestApproval({ verdictId: VERDICT_ID, justification: ` ${JUSTIFICATION} ` })),
    ).toEqual({ verdictId: VERDICT_ID, justification: JUSTIFICATION });
  });

  it('enforces the core justification floor and names the field (Req 12.1, 16.7)', () => {
    const parsed = parseRequestApproval({ verdictId: VERDICT_ID, justification: 'too short' });

    expect(fieldsOf(parsed)).toEqual(['justification']);
    expect(parsed.ok ? '' : parsed.fields[0]?.message).toContain(String(MIN_JUSTIFICATION_LENGTH));
  });

  it('refuses an id that could not name a stored record', () => {
    expect(
      fieldsOf(parseRequestApproval({ verdictId: 'has spaces', justification: JUSTIFICATION })),
    ).toEqual(['verdictId']);
    expect(
      fieldsOf(parseRequestApproval({ verdictId: 'a:b', justification: JUSTIFICATION })),
    ).toEqual(['verdictId']);
    expect(fieldsOf(parseRequestApproval({ justification: JUSTIFICATION }))).toEqual(['verdictId']);
  });

  it('drops anything else the caller attached, including an approver', () => {
    const parsed = valueOf(
      parseRequestApproval({
        verdictId: VERDICT_ID,
        justification: JUSTIFICATION,
        approver: 'me',
        eligibleApprovers: ['me'],
        status: 'APPROVED',
        requester: 'someone-else',
      }),
    );

    expect(Object.keys(parsed).sort()).toEqual(['justification', 'verdictId']);
  });
});

describe('parseExplainVerdict', () => {
  it('accepts a verdict id and drops the rest', () => {
    expect(valueOf(parseExplainVerdict({ verdictId: VERDICT_ID, action: 'ALLOW' }))).toEqual({
      verdictId: VERDICT_ID,
    });
  });

  it('names the field when the id is missing or unusable', () => {
    expect(fieldsOf(parseExplainVerdict({}))).toEqual(['verdictId']);
    expect(fieldsOf(parseExplainVerdict({ verdictId: '' }))).toEqual(['verdictId']);
    expect(fieldsOf(parseExplainVerdict({ verdictId: 'x'.repeat(200) }))).toEqual(['verdictId']);
  });
});

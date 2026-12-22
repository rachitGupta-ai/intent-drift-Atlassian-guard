import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Keeps `resources/agent-prompt.txt` and `manifest.yml` from drifting apart (Req 16.1, 16.8).
 *
 * The prompt is defence in depth: `src/services/intentContractBuilder.ts` refuses an agent-origin
 * amend and `src/core/approvalRules.ts` refuses an agent-origin approval whatever the prompt says.
 * What the prompt still has to get right is the inventory of tools it describes and the refusals it
 * states, so the two failures a reviewer cannot see by reading either file alone are checked here:
 * a prompt that names a tool the agent was never granted, and a prompt that quietly drops a
 * constraint the app enforces.
 */

const repoRoot = resolve(__dirname, '..');
const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

const manifest = read('manifest.yml');
const prompt = read('resources/agent-prompt.txt');

/** The prompt is hard-wrapped, so every phrase assertion runs against a single-space form. */
const flat = prompt.replace(/\s+/g, ' ');

/**
 * `key` to `name` for each `action` module entry. The `function` line is part of the pattern so the
 * `rovo:agent` entry (`key` + a `name` with spaces, then `description`) cannot match.
 */
const actionNamesByKey = (): ReadonlyMap<string, string> => {
  const entries = new Map<string, string>();
  const pattern = /- key: ([a-z][a-z0-9-]*)\s*\n\s+name: ([a-z][a-z0-9_]*)\s*\n\s+function: /g;
  for (const [, key, name] of manifest.matchAll(pattern)) {
    if (key !== undefined && name !== undefined) entries.set(key, name);
  }
  return entries;
};

/** The action keys `rovo:agent.actions` grants the agent, in manifest order. */
const agentActionKeys = (): readonly string[] => {
  const agentModule = /\n {2}rovo:agent:\n([\s\S]*?)\n {2}action:/.exec(manifest)?.[1];
  if (agentModule === undefined) throw new Error('no rovo:agent module in manifest.yml');

  const listStart = agentModule.indexOf('actions:');
  if (listStart < 0) throw new Error('rovo:agent declares no actions');

  return [...agentModule.slice(listStart).matchAll(/- ([a-z][a-z0-9-]*)/g)].flatMap(
    ([, key]) => key ?? [],
  );
};

/** Every lowercase snake_case token in the prompt. Domain terms are `Capitalised_Like_This`. */
const snakeCaseTokens = (): readonly string[] => [
  ...new Set(prompt.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []),
];

describe('Rovo agent prompt and manifest (Req 16.1)', () => {
  it('is the file the rovo:agent prompt reference resolves to', () => {
    expect(manifest).toContain('prompt: resource:app-assets;agent-prompt.txt');
    expect(manifest).toMatch(/- key: app-assets\n {4}path: resources\n/);
    expect(prompt.trim().length).toBeGreaterThan(0);
  });

  it('describes every action the agent is granted', () => {
    const names = actionNamesByKey();
    const granted = agentActionKeys();

    expect(granted).toHaveLength(4);

    const undeclared = granted.filter((key) => !names.has(key));
    expect(undeclared).toEqual([]);

    const unmentioned = granted.filter((key) => !prompt.includes(names.get(key) ?? '\u0000'));
    expect(unmentioned).toEqual([]);
  });

  it('names no tool the agent does not have', () => {
    const grantedNames = agentActionKeys().flatMap((key) => actionNamesByKey().get(key) ?? []);

    // A prompt that invents `approve_verdict` or `amend_intent_contract` would be caught here:
    // the only snake_case tokens it may use are the action names the manifest grants.
    expect([...snakeCaseTokens()].sort()).toEqual([...grantedNames].sort());
  });

  it('states that the agent cannot mutate an Intent_Contract (Req 2.5, 16.8)', () => {
    expect(flat).toMatch(/cannot create, amend, or delete an Intent_Contract/i);
    expect(flat).toContain('AGENT_CONTRACT_MUTATION_REJECTED');
    expect(flat).toMatch(/get_intent_contract is read-only/i);
  });

  it('states that the agent cannot approve or nominate an approver (Req 12.4, 16.8)', () => {
    expect(flat).toMatch(/cannot approve a Verdict, grant an override, or lift a BLOCK/i);
    expect(flat).toMatch(/request_approval only opens a request/i);
    expect(flat).toContain('AGENT_APPROVAL_REJECTED');
    expect(flat).toMatch(/cannot nominate, pick, or lobby an approver/i);
    expect(flat).toMatch(/issue panel/i);
  });

  it('grounds answers in action output rather than its own reasoning (Req 16.1)', () => {
    expect(flat).toMatch(/must come from the output of one of your four actions/i);
    expect(flat).toMatch(/Never invent a criterion, a threshold, a rule, a score, or a citation/i);
    expect(flat).toMatch(/Your reasoning is never a verdict/i);
    expect(flat).toMatch(/ALLOW, ASK, or BLOCK/);
    expect(flat).toMatch(/Drift_Score/);
    expect(flat).toMatch(/deciding rule/i);
    expect(flat).toMatch(/Reason_Codes/);
  });

  it('surfaces partial context instead of reporting a verdict as complete (Req 3.5)', () => {
    expect(flat).toContain('POSSIBLY_OMITTED');
    expect(flat).toContain('PARTIAL_CONTEXT');
    expect(flat).toMatch(/Never present a partial-context verdict as complete/i);
  });

  it('does not offer the agent a way to soften a verdict (Req 8.4, 17.2)', () => {
    expect(flat).toMatch(/declaring HUMAN over agent evidence yields MIXED, never HUMAN/);
    expect(flat).toMatch(/Do not widen or reword a declared scope/i);
    expect(flat).toMatch(/substitute or assumed intent/i);
    expect(flat).toMatch(/do not drop entries from changedPaths to lower a score/i);
    expect(flat).toMatch(/can only raise a Drift_Score inside the app, never lower it/i);
  });

  it('tells the agent to apply or ask about a pathToAllow removal, re-score, and stop (Req 25.15)', () => {
    expect(flat).toContain('pathToAllow');
    expect(flat).toMatch(/advice about a plan, not a Verdict/i);
    expect(flat).toMatch(/Never compute a removal yourself/i);
    expect(flat).toMatch(/call score_change_drift again with every path still planned/i);
    expect(flat).toMatch(/at most three such attempts/i);
  });

  it('relies on already-redacted action output (Req 22.4, 22.5)', () => {
    expect(flat).toMatch(/Action output is already redacted/i);
    expect(flat).toMatch(/Never echo secrets/i);
    expect(flat).toMatch(/never raw diff content/i);
  });

  it('reads as a system prompt, not documentation', () => {
    const lines = prompt.split('\n');

    expect(prompt.length).toBeLessThan(8_000);
    expect(lines.filter((line) => line.startsWith('#'))).toEqual([]);
    expect(lines.filter((line) => line.includes('```'))).toEqual([]);
    expect(lines.filter((line) => line.length > 100)).toEqual([]);
  });
});

/**
 * The panel's resolver round trip, and the accessibility rules the rendered page must keep
 * (spec task 24.2, Req 15.1–15.6).
 *
 * Two things are checked here that `panelView.test.ts` cannot reach.
 *
 * **The call layer.** `@forge/bridge` is mocked, so no resolver runs: what is asserted is that
 * the panel calls the definition keys the resolver actually registers, unwraps the envelope
 * `invoke` returns, and converts a rejected platform call into a `FAILED` refusal rather than
 * letting it reach the page as an exception. The key list is compared against
 * `PANEL_DEFINITION_KEYS` itself, so a typo in a definition name fails here instead of at runtime
 * in front of a user.
 *
 * **The rendered page.** `index.tsx` is JSX and cannot be rendered in this suite, but the
 * accessibility rules Req 15.5 asks for are structural and visible in the source: every table
 * goes through the one captioned wrapper, every input id is bound to a `Label labelFor`, every
 * spinner is labelled, every control's visible text is the accessible name the view model built,
 * and every lozenge has textual content beside it. Reading the file is a weaker check than
 * rendering it, and it is the one available; it catches the regression that matters, which is a
 * table or a control added later without its label.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PANEL_DEFINITION_KEYS } from '../../src/surfaces/panel/resolver';
import {
  PANEL_DEFINITIONS,
  panelClient,
  readPanelResponse,
} from '../../static/panel/src/client';

/**
 * Hoisted alongside the `vi.mock` call below, so the stub exists before `client.ts` is imported
 * and binds to `@forge/bridge`. No resolver runs in this suite.
 */
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@forge/bridge', () => ({ invoke }));

const repoRoot = resolve(__dirname, '..', '..');
const source = readFileSync(resolve(repoRoot, 'static/panel/src/index.tsx'), 'utf8');

afterEach(() => {
  invoke.mockReset();
});

/* -------------------------------------------------------------------------- */
/* The call layer                                                             */
/* -------------------------------------------------------------------------- */

describe('panelClient', () => {
  it('only calls definitions the resolver registers', () => {
    for (const definition of Object.values(PANEL_DEFINITIONS)) {
      expect(PANEL_DEFINITION_KEYS as readonly string[]).toContain(definition);
    }
  });

  it('calls each definition by its key, with the payload the page supplied', async () => {
    invoke.mockResolvedValue({ ok: true });

    await panelClient.getPanelData({ verdictLimit: 5 });
    await panelClient.refreshContract();
    await panelClient.listLinkedPullRequests({ issueId: '10001' });
    await panelClient.scorePullRequest({ preflight: true, changedPaths: 'a.ts' });
    await panelClient.requestApproval({ verdictId: 'v-1', justification: 'x'.repeat(30) });
    await panelClient.resolveApproval({ requestId: 'req-1', decision: 'APPROVE' });

    expect(invoke.mock.calls.map((call) => call[0])).toEqual([
      'getPanelData',
      'refreshContract',
      'listLinkedPullRequests',
      'scorePullRequest',
      'requestApproval',
      'resolveApproval',
    ]);
    expect(invoke.mock.calls[0]?.[1]).toEqual({ verdictLimit: 5 });
    expect(invoke.mock.calls[3]?.[1]).toEqual({ preflight: true, changedPaths: 'a.ts' });
    expect(invoke.mock.calls[5]?.[1]).toEqual({ requestId: 'req-1', decision: 'APPROVE' });
  });

  it('unwraps the body envelope and the bare payload alike', () => {
    expect(readPanelResponse({ body: { ok: true, workItemKey: 'IDG-42' } })).toEqual({
      ok: true,
      workItemKey: 'IDG-42',
    });
    expect(readPanelResponse({ ok: false, outcome: 'DENIED' })).toEqual({
      ok: false,
      outcome: 'DENIED',
    });
  });

  it('turns a response it cannot read into a failure, not into empty fields', () => {
    for (const malformed of [null, undefined, 'nope', 42, {}, { body: { version: 3 } }]) {
      const response = readPanelResponse(malformed);

      expect(response.ok).toBe(false);
      expect(response).toMatchObject({ outcome: 'FAILED', failure: 'ENGINE_ERROR' });
    }
  });

  it('turns a rejected platform call into a failure the page can render', async () => {
    invoke.mockRejectedValue(new Error('network'));

    const response = await panelClient.getPanelData();

    expect(response.ok).toBe(false);
    expect(response).toMatchObject({ outcome: 'FAILED', failure: 'ENGINE_ERROR' });
    // The thrown error's own message never reaches the page (Req 22.4).
    expect(JSON.stringify(response)).not.toContain('network');
  });

  it('passes a refusal through untouched, in the kind the resolver chose', async () => {
    const denied = {
      ok: false,
      outcome: 'DENIED',
      denial: 'EDIT_DENIED',
      workItemKey: 'IDG-42',
      message: 'Refreshing the intent contract needs edit permission on this work item.',
    };

    invoke.mockResolvedValue({ body: denied });

    expect(await panelClient.refreshContract()).toEqual(denied);
  });
});

/* -------------------------------------------------------------------------- */
/* Accessibility of the rendered page                                         */
/* -------------------------------------------------------------------------- */

describe('index.tsx accessibility', () => {
  it('routes every table through the one captioned and labelled wrapper', () => {
    const tables = source.match(/<DynamicTable/g) ?? [];

    expect(tables).toHaveLength(1);
    expect(source).toContain('caption={table.caption}');
    expect(source).toContain('label={table.caption}');
    expect(source).toContain('emptyView={<Text>{table.empty}</Text>}');
    // Every table rendered on the page goes through it.
    expect((source.match(/<Figures /g) ?? []).length).toBeGreaterThan(5);
  });

  it('binds every input to a visible label', () => {
    // The static inputs: the label and the control name the same id.
    for (const field of ['changedPaths', 'diffSummary', 'authorship', 'narrative', 'pullRequest']) {
      expect(source, field).toContain(`labelFor={PANEL_INPUTS.${field}.id}`);
      expect(source, field).toContain(`{PANEL_INPUTS.${field}.label}`);
      expect(source, field).toMatch(
        new RegExp(`(id|inputId)=\\{PANEL_INPUTS\\.${field}\\.id\\}`),
      );
      expect(source, field).toContain(`{PANEL_INPUTS.${field}.helper}`);
    }

    // The justification field is one per verdict, so its id is derived and bound to the same value.
    expect(source).toContain('labelFor={inputId}');
    expect(source).toContain('id={inputId}');
    expect(source).toContain('{PANEL_INPUTS.justification.label}');
  });

  it('labels every spinner', () => {
    const spinners = source.match(/<Spinner[^/]*\/>/g) ?? [];

    expect(spinners.length).toBeGreaterThan(2);
    for (const spinner of spinners) {
      expect(spinner).toMatch(/label="[^"]+"/);
    }
  });

  it('gives every lozenge textual content', () => {
    const lozenges = source.match(/<Lozenge[^>]*>[\s\S]*?<\/Lozenge>/g) ?? [];

    expect(lozenges.length).toBeGreaterThan(3);
    for (const lozenge of lozenges) {
      const body = lozenge.replace(/<Lozenge[^>]*>/, '').replace('</Lozenge>', '').trim();

      expect(body).not.toBe('');
      // The content is a string or a string-valued expression, never an icon or a bare colour.
      expect(body).not.toMatch(/<(Icon|Box|Image)/);
    }
  });

  it('renders the verdict action as a word and a sentence beside the lozenge', () => {
    expect(source).toContain('<Lozenge appearance={action.appearance}>{action.text}</Lozenge>');
    expect(source).toContain('<Text>{action.label}</Text>');
    expect(source).toContain('<ActionBadge action={card.action} />');
    expect(source).toContain('<ActionBadge action={result.action} />');
  });

  it('gives every button a non-empty accessible name, from the view model where it repeats', () => {
    const buttons = source.match(/<Button[\s\S]*?<\/Button>/g) ?? [];

    expect(buttons.length).toBeGreaterThan(3);
    for (const button of buttons) {
      const body = button.replace(/<Button[\s\S]*?>/, '').replace('</Button>', '').trim();

      expect(body).not.toBe('');
    }

    // The repeated per-verdict controls use the unique names the view model built, so a screen
    // reader never hears "Approve override" three times with nothing to tell them apart.
    expect(source).toContain('{section.approveControl.name}');
    expect(source).toContain('{section.rejectControl.name}');
    expect(source).toContain('{card.requestControl.name}');
  });

  it('renders every refusal through the one component that keeps the kinds distinct', () => {
    expect(source).toContain('const Refusal = (');
    expect(source).toContain('title={refusal.title}');
    expect(source).toContain('appearance={refusal.appearance}');
    expect(source).toContain('{refusal.meaning}');
    // The kind and the code are text on the page, so neither is carried by colour alone.
    expect(source).toContain('{refusal.kind} · {refusal.code}');
    // A refusal view has no action or score to render, and the page does not invent one.
    expect(source).not.toMatch(/refusal\.(action|driftScore|score)/);
  });

  it('renders section messages with a text title rather than coloured text', () => {
    const messages = source.match(/<SectionMessage[^>]*>/g) ?? [];

    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message).toMatch(/title=\{/);
      expect(message).toMatch(/appearance=\{/);
    }
  });

  it('shows the approve control from the request status, never from the pool hint', () => {
    expect(source).toContain('{section.controlsVisible ? (');
    // The page must not gate a control on the display hint; `ApprovalService` is the authority.
    expect(source).not.toMatch(/viewerInApproverPool\s*(\?|&&)/);
    expect(source).not.toMatch(/pool\.resolved\s*(\?|&&)[^:]*Button/);
  });

  it('reports a partial history and a withheld record from the view model', () => {
    expect(source).toContain('historyNoticeView(data.history, data.budget)');
    expect(source).toContain('<Notices notices={history.notices} />');
    expect(source).toContain('<Lozenge appearance={history.appearance}>{history.label}</Lozenge>');
  });

  it('loads through the client and never calls invoke directly', () => {
    expect(source).not.toContain("from '@forge/bridge'");
    expect(source).toContain("from './client'");
    expect((source.match(/panelClient\./g) ?? []).length).toBeGreaterThan(4);
  });
});

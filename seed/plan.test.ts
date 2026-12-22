/**
 * The demo plan and the pre-flight fixtures (Req 21.1, 21.2, 21.5).
 *
 * These are content assertions, and content is exactly what drifts when someone improves the
 * prose. The one worth understanding before editing a work item's wording:
 *
 * > A Declared_Area is derived from any path-like token in the work item's text. So naming a
 * > scenario's out-of-scope path in its own description authorizes that path, Scope_Mismatch
 * > drops to 0, and the scope-creep scene stops being about scope creep.
 *
 * The same trap applies to the parent epic, whose text joins every child's contract.
 */

import { describe, expect, it } from 'vitest';

import {
  buildPreflightFixtures,
  fixtureFileName,
  serializeFixture,
  writePreflightFixtures,
} from './fixtures';
import type { SeedWorkItem } from './plan';
import {
  ACCEPTANCE_CRITERIA_HEADING,
  DECLARED_AREAS_HEADING,
  PROTECTED_AREA_GLOB,
  SEED_LABEL,
  buildSeedPlan,
  criterionLine,
  markerLabel,
  renderPageStorage,
  renderWorkItemDescription,
  workItemText,
} from './plan';

const plan = buildSeedPlan();

/** URLs are removed before Declared_Areas are derived, so they are removed here too. */
const withoutUrls = (text: string): string => text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');

/** Page URLs as the seeder would supply them, so descriptions render with their links. */
const pageUrls = Object.fromEntries(
  plan.pages.map((page) => [
    page.marker,
    `https://idg-demo.atlassian.net/wiki/spaces/${plan.spaceKey}/pages/1001/${encodeURIComponent(page.title)}`,
  ]),
);

const byMarker = (marker: string): SeedWorkItem => {
  const found = [plan.epic, ...plan.workItems].find((item) => item.marker === marker);
  if (found === undefined) {
    throw new Error(`no work item '${marker}' in the plan`);
  }
  return found;
};

describe('buildSeedPlan', () => {
  it('seeds at least five work items with criteria and declared paths (Req 21.1)', () => {
    const substantive = plan.workItems.filter(
      (item) => (item.criteria ?? []).length > 0 && (item.declaredAreas ?? []).length > 0,
    );

    expect(plan.workItems.length).toBeGreaterThanOrEqual(5);
    expect(substantive.length).toBeGreaterThanOrEqual(5);
  });

  it('covers the five walkthrough scenes (Req 21.2)', () => {
    const scenes = new Set(plan.scenarios.map((scenario) => scenario.scene));

    expect([...scenes].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(plan.scenarios.map((scenario) => scenario.id)).toContain('aligned-human');
    expect(plan.scenarios.map((scenario) => scenario.id)).toContain('agent-scope-creep');
    expect(plan.scenarios.map((scenario) => scenario.id)).toContain('protected-area');
    expect(plan.scenarios.map((scenario) => scenario.id)).toContain('cross-team');
    expect(plan.scenarios.map((scenario) => scenario.id)).toContain('partial-context');
  });

  it('expects the verdict each scene is named for', () => {
    const expected = new Map(plan.scenarios.map((scenario) => [scenario.id, scenario.expectedAction]));

    expect(expected.get('aligned-human')).toBe('ALLOW');
    expect(expected.get('agent-scope-creep')).toBe('ASK');
    expect(expected.get('protected-area')).toBe('BLOCK');
    expect(expected.get('cross-team')).toBe('ASK');
    // Scene 5 is about the reason code, not the action.
    expect(expected.get('partial-context')).toBe('ANY');
  });

  it('seeds two team stand-ins, two dependencies, and a goal page', () => {
    expect(plan.components).toHaveLength(2);
    expect(plan.dependencies).toHaveLength(2);
    expect(plan.pages.map((page) => page.marker)).toContain('goal');
  });

  it('names components with more than one word, so a component cannot widen scope', () => {
    // A COMPONENT Declared_Area matches a path only when every token of its name is in that
    // path. A single-word name like 'Checkout' would authorize every path containing that word.
    for (const component of plan.components) {
      expect(component.name.trim().split(/\s+/).length).toBeGreaterThan(1);
    }
  });

  it('points the protected-area scenario at the glob the admin page needs', () => {
    const scenario = plan.scenarios.find((entry) => entry.id === 'protected-area');

    expect(scenario?.outOfScopePaths.some((path) => path.includes('/auth/'))).toBe(true);
    expect(scenario?.manualSteps.join(' ')).toContain(PROTECTED_AREA_GLOB);
    expect(scenario?.expectedReasonCodes).toContain('PROTECTED_AREA');
  });

  it('leaves one work item with no intent at all, so ASK is the honest answer (Req 1.7)', () => {
    const spike = byMarker('insufficient-intent');

    expect(spike.withoutDescription).toBe(true);
    expect(renderWorkItemDescription(spike, pageUrls)).toBeNull();
    expect(workItemText(spike, pageUrls)).toBe('');
  });
});

describe('work item text', () => {
  it('renders the headings the criteria extractor keys on', () => {
    const text = workItemText(byMarker('aligned-human'), pageUrls);

    expect(text).toContain(`## ${ACCEPTANCE_CRITERIA_HEADING}`);
    expect(text).toContain(`## ${DECLARED_AREAS_HEADING}`);
    expect(text).toContain('- AC-1 ');
    expect(text).toContain('- src/gateway/**');
    expect(text).toContain('Specification: https://');
  });

  it('numbers criteria from AC-1 so the extractor keeps the labels', () => {
    expect(criterionLine(0, 'something')).toBe('AC-1 something');
    expect(criterionLine(2, 'something')).toBe('AC-3 something');
  });

  it('keeps every path token out of the epic, whose text joins every child contract', () => {
    const text = withoutUrls(workItemText(plan.epic, pageUrls));

    // A single glob here would authorize that area on all six work items at once.
    expect(text).not.toMatch(/\//);
  });

  it('never names a scenario’s out-of-scope paths in its own work item (Req 21.2)', () => {
    for (const scenario of plan.scenarios) {
      const item = byMarker(scenario.workItemMarker);
      const text = workItemText(item, pageUrls);

      for (const path of scenario.outOfScopePaths) {
        expect(text).not.toContain(path);
        // Nor the directory the path sits in, which a glob would also authorize.
        const directory = path.includes('/') ? `${path.slice(0, path.lastIndexOf('/'))}/` : path;
        expect(text).not.toContain(directory);
      }
    }
  });

  it('never names a scenario’s out-of-scope paths in its linked spec pages either', () => {
    for (const scenario of plan.scenarios) {
      const item = byMarker(scenario.workItemMarker);
      const linked = plan.pages.filter((page) => (item.pageMarkers ?? []).includes(page.marker));
      const pageText = linked.map((page) => renderPageStorage(page)).join('\n');

      for (const path of scenario.outOfScopePaths) {
        expect(pageText).not.toContain(path);
      }
    }
  });

  it('keeps every in-scope path inside a declared area', () => {
    for (const scenario of plan.scenarios) {
      const item = byMarker(scenario.workItemMarker);
      const areas = item.declaredAreas ?? [];

      for (const path of scenario.inScopePaths) {
        const authorized = areas.some((area) => {
          const prefix = area.replace(/\*+$/, '').replace(/[^/]*\*[^/]*$/, '');
          return prefix.length > 0 && path.startsWith(prefix);
        });
        expect(authorized, `${path} should sit inside ${areas.join(', ')}`).toBe(true);
      }
    }
  });

  it('links only the pages that have a URL, so a description never carries a broken link', () => {
    const item = byMarker('partial-context');

    const text = workItemText(item, {});

    expect(text).not.toContain('Specification:');
    expect(workItemText(item, pageUrls)).toContain('Specification:');
  });
});

describe('markers', () => {
  it('derives a label from the marker', () => {
    expect(markerLabel('agent-scope-creep')).toBe(`${SEED_LABEL}-agent-scope-creep`);
  });

  it('gives every work item a distinct marker', () => {
    const markers = [plan.epic, ...plan.workItems].map((item) => item.marker);

    expect(new Set(markers).size).toBe(markers.length);
  });

  it('gives every page a distinct title, which is its natural key', () => {
    const titles = plan.pages.map((page) => page.title);

    expect(new Set(titles).size).toBe(titles.length);
  });
});

describe('buildPreflightFixtures', () => {
  const keys = Object.fromEntries(
    plan.scenarios.map((scenario, index) => [scenario.workItemMarker, `IDG-${index + 2}`]),
  );

  it('builds one fixture per scenario, in scene order', () => {
    const built = buildPreflightFixtures(plan, keys);

    expect(built.planned).toHaveLength(plan.scenarios.length);
    expect(built.skipped).toHaveLength(0);
    expect(built.planned[0]?.fileName).toBe(fixtureFileName(0, 'aligned-human'));
  });

  it('marks every fixture as an agent-authored pre-flight request (Req 17.2, 17.4)', () => {
    const built = buildPreflightFixtures(plan, keys);

    for (const item of built.planned) {
      expect(item.fixture.expect.authorshipType).toBe('AGENT');
      expect(item.fixture.expect.preflight).toBe(true);
      expect(item.fixture.tool).toBe('score_change_drift');
    }
  });

  it('sends the changed paths as the comma-separated string the tool declares', () => {
    const built = buildPreflightFixtures(plan, keys);
    const creep = built.planned.find((item) => item.fixture.scenario === 'agent-scope-creep');

    expect(creep?.fixture.input.changedPaths).toContain(', ');
    expect(creep?.fixture.input.changedPaths.split(', ')).toEqual([
      ...(creep?.fixture.inScopePaths ?? []),
      ...(creep?.fixture.outOfScopePaths ?? []),
    ]);
  });

  it('skips a scenario whose work item was not seeded rather than naming a missing key', () => {
    const built = buildPreflightFixtures(plan, {});

    expect(built.planned).toHaveLength(0);
    expect(built.skipped).toHaveLength(plan.scenarios.length);
    expect(built.skipped[0]?.reason).toContain('not seeded');
  });

  it('writes one file per planned fixture', async () => {
    const files = new Map<string, string>();

    const result = await writePreflightFixtures('/tmp/preflight', buildPreflightFixtures(plan, keys), {
      mkdir: async () => undefined,
      writeFile: async (path, contents) => {
        files.set(path, contents);
      },
      join: (...segments) => segments.join('/'),
    });

    expect(result.written).toHaveLength(plan.scenarios.length);
    expect(result.failed).toHaveLength(0);
    expect(files.get('/tmp/preflight/01-aligned-human.json')).toContain('"scenario": "aligned-human"');
  });

  it('reports a write failure rather than throwing, since the site data is already in place', async () => {
    const result = await writePreflightFixtures('/tmp/preflight', buildPreflightFixtures(plan, keys), {
      mkdir: async () => undefined,
      writeFile: async () => {
        throw new Error('EACCES: permission denied');
      },
      join: (...segments) => segments.join('/'),
    });

    expect(result.written).toHaveLength(0);
    expect(result.failed).toHaveLength(plan.scenarios.length);
    expect(result.failed[0]?.reason).toContain('EACCES');
  });

  it('reports every fixture as failed when the directory cannot be created', async () => {
    const result = await writePreflightFixtures('/tmp/preflight', buildPreflightFixtures(plan, keys), {
      mkdir: async () => {
        throw new Error('EROFS: read-only file system');
      },
      writeFile: async () => {
        throw new Error('should not be reached');
      },
      join: (...segments) => segments.join('/'),
    });

    expect(result.written).toHaveLength(0);
    expect(result.failed).toHaveLength(plan.scenarios.length);
    expect(result.failed[0]?.reason).toContain('could not create');
  });

  it('serializes identically on a second run, so a reseed leaves no diff (Req 21.3)', () => {
    const first = buildPreflightFixtures(plan, keys).planned.map((item) =>
      serializeFixture(item.fixture),
    );
    const second = buildPreflightFixtures(plan, keys).planned.map((item) =>
      serializeFixture(item.fixture),
    );

    expect(second).toEqual(first);
    expect(first[0]?.endsWith('\n')).toBe(true);
    // No timestamp, no run id: nothing that would churn the file on every run.
    expect(first.join('')).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});

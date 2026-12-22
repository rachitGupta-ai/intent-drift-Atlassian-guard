/**
 * What `manifest.yml` says the MCP surface is (spec task 35.2, Req 17.1).
 *
 * The pre-flight check asserts that the deployed server exposes **exactly** the four action tools
 * and no others. That assertion is only worth making if the expected set comes from the artefact
 * that decides it, so this module reads it out of the manifest text rather than carrying a list.
 * An extra tool on the server is then a finding; a fifth action added to `rovo:mcp.tools` is a
 * change to what the check expects, in one place, with no edit here.
 *
 * The readers are the ones `test/mcpDocs.test.ts` and `test/installDocs.test.ts` already use for
 * the same job — the `rovo:mcp` tool keys, the `action` key-to-name map, the declared input field
 * names — restated here because those live in tests and this runs as a program. They are held to
 * the manifest by `mcpManifest.test.ts`, which parses the real file rather than a sample, so a
 * manifest edit that broke a pattern fails the suite instead of silently returning nothing.
 *
 * ## Why the app id is a refusal and not a default
 *
 * The endpoint is `https://mcp.atlassian.com/forge/<appId>`, where `<appId>` is the UUID part of
 * `app.id` — everything after `ari:cloud:ecosystem::app/`, not the whole ARI. The repository
 * carries the placeholder `00000000-0000-0000-0000-000000000000`, which `forge register` rewrites.
 * Connecting to the placeholder endpoint reaches *somebody else's* namespace or nothing at all,
 * and the failure arrives as a transport error that reads like a bug in this script. So a
 * placeholder id — from the manifest, from `--app-id`, or inside `--endpoint` — is refused by name
 * with the command that fixes it, before a single request is made.
 *
 * Nothing here reads the file system, the clock, or the network: the manifest text arrives as a
 * string. `scripts/mcp-preflight-check.ts` is the only thing that reads the file.
 */

/* -------------------------------------------------------------------------- */
/* Constants (mirrored from the app; held to it by mcpManifest.test.ts)       */
/* -------------------------------------------------------------------------- */

/**
 * The `rovo:mcp` module key, as `src/surfaces/actions/mcpResponse.ts` declares it.
 *
 * Copied rather than imported for the reason `scripts/decisionArtefacts.ts` gives: a script in a
 * plain Node process must not reach into the app's surfaces, where a Forge import is one
 * convenience import away. `mcpManifest.test.ts` reads both the manifest and that source as text
 * and holds this copy to them.
 */
export const MCP_MODULE_KEY = 'idg-mcp';

/** The MCP endpoint prefix, as `docs/mcp/README.md` documents it (Req 17.1). */
export const MCP_ENDPOINT_PREFIX = 'https://mcp.atlassian.com/forge/';

/** The host the endpoint is expected on. A different one is reported, not refused. */
export const MCP_ENDPOINT_HOST = 'mcp.atlassian.com';

/** The unregistered `app.id` the repository carries until `forge register` rewrites it. */
export const PLACEHOLDER_APP_ID = '00000000-0000-0000-0000-000000000000';

/** The command that replaces the placeholder, named in every refusal that mentions it. */
export const REGISTER_COMMAND = 'forge register';

const APP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

/** One tool, as the manifest declares it: the `action` key, its `name`, and its input fields. */
export interface ManifestTool {
  /** The `action` module key, which is what `rovo:mcp.tools` references. */
  readonly key: string;
  /** The tool name an MCP client sees, e.g. `score_change_drift`. */
  readonly name: string;
  /** The declared input field names, in manifest order. */
  readonly inputs: readonly string[];
}

/** What the manifest says about the MCP surface. */
export interface McpManifestFacts {
  readonly moduleKey: string;
  /** In manifest order. The check asserts the server's list equals these names exactly. */
  readonly tools: readonly ManifestTool[];
  /** The UUID part of `app.id`, or `null` when the manifest carries no readable id. */
  readonly appId: string | null;
  /** True when `appId` is still {@link PLACEHOLDER_APP_ID}. */
  readonly appIdIsPlaceholder: boolean;
}

export type ManifestResult =
  | { readonly ok: true; readonly facts: McpManifestFacts }
  | { readonly ok: false; readonly errors: readonly string[] };

/* -------------------------------------------------------------------------- */
/* Readers                                                                    */
/* -------------------------------------------------------------------------- */

/** The `  action:` block, which ends where the next top-level module key begins. */
const actionSection = (manifest: string): string => {
  const start = manifest.indexOf('\n  action:');
  if (start < 0) {
    return '';
  }

  const rest = manifest.slice(start + 1);
  const end = /\n {2}[a-z][a-zA-Z0-9:]*:/.exec(rest.slice(1))?.index;

  return end === undefined ? rest : rest.slice(0, end + 1);
};

/**
 * `key` to `name` for each `action` module entry.
 *
 * The `function:` line is part of the pattern so the `rovo:agent` entry — which also has a `key`
 * and a `name`, but a prose one followed by `description:` — cannot match.
 */
export const actionNamesByKey = (manifest: string): ReadonlyMap<string, string> => {
  const entries = new Map<string, string>();
  const pattern = /- key: ([a-z][a-z0-9-]*)\s*\n\s+name: ([a-z][a-z0-9_]*)\s*\n\s+function: /g;

  for (const [, key, name] of manifest.matchAll(pattern)) {
    if (key !== undefined && name !== undefined) {
      entries.set(key, name);
    }
  }

  return entries;
};

/** The declared input field names for one action key, in manifest order. */
export const actionInputs = (manifest: string, key: string): readonly string[] => {
  const section = actionSection(manifest);
  const start = section.indexOf(`- key: ${key}\n`);
  if (start < 0) {
    return [];
  }

  const entry = section.slice(start).split(/\n {4}- key: /)[0] ?? '';
  const inputsAt = entry.indexOf('inputs:');
  if (inputsAt < 0) {
    return [];
  }

  return [...entry.slice(inputsAt).matchAll(/\n {8}([A-Za-z][A-Za-z0-9]*):\n/g)].flatMap(
    ([, field]) => field ?? [],
  );
};

/** The action keys the single `rovo:mcp` module exposes as tools, in manifest order. */
export const mcpToolKeys = (manifest: string): readonly string[] => {
  const start = manifest.indexOf(`- key: ${MCP_MODULE_KEY}\n`);
  if (start < 0) {
    return [];
  }

  const toolsAt = manifest.indexOf('tools:', start);
  if (toolsAt < 0) {
    return [];
  }

  const keys: string[] = [];
  for (const line of manifest.slice(toolsAt).split('\n').slice(1)) {
    const match = /^\s+- ([a-z][a-z0-9-]*)\s*$/.exec(line);
    if (match?.[1] === undefined) {
      break;
    }
    keys.push(match[1]);
  }

  return keys;
};

/** How many `rovo:mcp` modules the manifest declares. Exactly one is allowed (Req 17.1). */
export const mcpModuleCount = (manifest: string): number =>
  (manifest.match(/\n {2}rovo:mcp:/g) ?? []).length;

/** The UUID part of `app.id`, or `null`. The whole ARI is not the app id (`docs/mcp/README.md`). */
export const appIdFrom = (manifest: string): string | null => {
  const match = /\n {2}id: ari:cloud:ecosystem::app\/([0-9a-fA-F-]+)/.exec(manifest);
  const raw = match?.[1]?.trim();

  return raw !== undefined && APP_ID_PATTERN.test(raw) ? raw.toLowerCase() : null;
};

/**
 * Reads the MCP surface out of a manifest.
 *
 * Reports every problem at once rather than the first, like the seed's credential loader: an
 * operator setting this up should learn about the missing module *and* the unregistered id in one
 * run. A placeholder app id is **not** an error here — it is a fact, which
 * {@link resolveEndpoint} refuses only if nothing else supplied an id.
 */
export const readMcpManifest = (manifest: string): ManifestResult => {
  const errors: string[] = [];

  if (typeof manifest !== 'string' || manifest.trim().length === 0) {
    return { ok: false, errors: ['manifest.yml is empty or could not be read.'] };
  }

  const modules = mcpModuleCount(manifest);
  if (modules === 0) {
    errors.push(
      'manifest.yml declares no `rovo:mcp` module, so the app exposes no MCP endpoint at all (Req 17.1).',
    );
  } else if (modules > 1) {
    errors.push(
      `manifest.yml declares ${modules} \`rovo:mcp\` modules; the platform allows exactly one (Req 17.1).`,
    );
  }

  const keys = mcpToolKeys(manifest);
  if (modules === 1 && keys.length === 0) {
    errors.push(
      `the \`${MCP_MODULE_KEY}\` module declares no tools, so there is nothing for an MCP client to call.`,
    );
  }

  const names = actionNamesByKey(manifest);
  const undeclared = keys.filter((key) => !names.has(key));
  if (undeclared.length > 0) {
    errors.push(
      `\`${MCP_MODULE_KEY}\` exposes ${undeclared.length} key(s) that no \`action\` module declares, so they have no tool name: ${undeclared.join(', ')}.`,
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const appId = appIdFrom(manifest);

  return {
    ok: true,
    facts: {
      moduleKey: MCP_MODULE_KEY,
      tools: keys.map((key) => ({
        key,
        name: names.get(key) ?? key,
        inputs: actionInputs(manifest, key),
      })),
      appId,
      appIdIsPlaceholder: appId === PLACEHOLDER_APP_ID,
    },
  };
};

/** The tool the fixtures replay, by the name the manifest gives it. */
export const scoreToolName = (facts: McpManifestFacts): string | null =>
  facts.tools.find((tool) => tool.key === 'score-change-drift')?.name ?? null;

/* -------------------------------------------------------------------------- */
/* The endpoint                                                               */
/* -------------------------------------------------------------------------- */

export interface EndpointSources {
  /** `--endpoint`, a whole URL. Highest precedence: an operator overriding everything. */
  readonly endpoint?: string | undefined;
  /** `--app-id`, the UUID from the *deployed* manifest. */
  readonly appId?: string | undefined;
  /** `app.id` in the repository's `manifest.yml`, which may still be the placeholder. */
  readonly manifestAppId?: string | null | undefined;
}

export interface ResolvedEndpoint {
  readonly url: string;
  /** The app id the URL names, when it has the documented `/forge/<appId>` shape. */
  readonly appId: string | null;
  /** Where the id came from, for the report line. */
  readonly source: 'ENDPOINT_FLAG' | 'APP_ID_FLAG' | 'MANIFEST';
  /** Anything a reader should know that is not bad enough to refuse — a non-Atlassian host. */
  readonly notes: readonly string[];
}

export type EndpointResult =
  | { readonly ok: true; readonly endpoint: ResolvedEndpoint }
  | { readonly ok: false; readonly errors: readonly string[] };

const placeholderRefusal = (where: string): string =>
  `${where} is the unregistered placeholder ${PLACEHOLDER_APP_ID}. Run \`${REGISTER_COMMAND}\` (which rewrites app.id in manifest.yml), deploy, and pass the registered id with --app-id, or read it from the deployed manifest. The app id is the UUID part of app.id, not the whole ari:cloud:ecosystem::app/... ARI.`;

/**
 * Turns the flags and the manifest into one endpoint, or into the reasons there is not one.
 *
 * Precedence is `--endpoint`, then `--app-id`, then the manifest. The placeholder is refused from
 * all three: an operator who passed it deliberately still cannot reach their app with it, and a
 * refusal that named only the manifest would send them editing the wrong thing.
 */
export const resolveEndpoint = (sources: EndpointSources): EndpointResult => {
  const notes: string[] = [];
  const raw = sources.endpoint?.trim() ?? '';

  if (raw.length > 0) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return {
        ok: false,
        errors: [`--endpoint '${raw}' is not a URL. Expected ${MCP_ENDPOINT_PREFIX}<appId>.`],
      };
    }

    if (url.protocol !== 'https:') {
      return {
        ok: false,
        errors: [
          '--endpoint must be https. A bearer token on a clear-text connection is a credential on the wire.',
        ],
      };
    }
    if (url.username !== '' || url.password !== '') {
      return {
        ok: false,
        errors: [
          '--endpoint must not embed credentials. The access token is read from the environment only.',
        ],
      };
    }
    if (url.hostname !== MCP_ENDPOINT_HOST) {
      notes.push(
        `--endpoint points at ${url.hostname} rather than ${MCP_ENDPOINT_HOST}; this is not the Forge MCP endpoint the app is published on.`,
      );
    }

    const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
    const last = segments[segments.length - 1] ?? '';
    const appId = APP_ID_PATTERN.test(last) ? last.toLowerCase() : null;

    if (appId === PLACEHOLDER_APP_ID) {
      return { ok: false, errors: [placeholderRefusal('the app id in --endpoint')] };
    }
    if (appId === null) {
      notes.push(
        `--endpoint does not end in an app id, so the ${MCP_ENDPOINT_PREFIX}<appId> shape could not be confirmed.`,
      );
    }

    return { ok: true, endpoint: { url: url.toString(), appId, source: 'ENDPOINT_FLAG', notes } };
  }

  const flagged = sources.appId?.trim() ?? '';
  if (flagged.length > 0) {
    if (!APP_ID_PATTERN.test(flagged)) {
      return {
        ok: false,
        errors: [
          `--app-id '${flagged}' is not a UUID. It is the part of app.id after 'ari:cloud:ecosystem::app/', not the whole ARI.`,
        ],
      };
    }
    const appId = flagged.toLowerCase();
    if (appId === PLACEHOLDER_APP_ID) {
      return { ok: false, errors: [placeholderRefusal('--app-id')] };
    }

    return {
      ok: true,
      endpoint: { url: `${MCP_ENDPOINT_PREFIX}${appId}`, appId, source: 'APP_ID_FLAG', notes },
    };
  }

  const fromManifest = sources.manifestAppId ?? null;
  if (fromManifest === null) {
    return {
      ok: false,
      errors: [
        `manifest.yml carries no readable app.id, so there is no endpoint to connect to. Run \`${REGISTER_COMMAND}\`, or pass --app-id <uuid> or --endpoint ${MCP_ENDPOINT_PREFIX}<appId>.`,
      ],
    };
  }
  if (fromManifest === PLACEHOLDER_APP_ID) {
    return { ok: false, errors: [placeholderRefusal('app.id in manifest.yml')] };
  }

  return {
    ok: true,
    endpoint: {
      url: `${MCP_ENDPOINT_PREFIX}${fromManifest}`,
      appId: fromManifest,
      source: 'MANIFEST',
      notes,
    },
  };
};

/**
 * The panel's one way of talking to its resolver.
 *
 * Eight definitions, called by the keys `PANEL_DEFINITION_KEYS` registers, with the envelope
 * `invoke` wraps a response in unwrapped once, here, rather than at eight call sites.
 *
 * ## Why an unreadable response is not an empty one
 *
 * `invoke` resolves either to the payload or to `{ body, metadata }`, and a response that is
 * neither — an older deployment, a platform change, a rejected call — must not be rendered as
 * though its fields were simply absent. {@link readPanelResponse} turns anything it cannot
 * recognise into a `FAILED` refusal, so the page says "this could not be read" instead of
 * drawing a contract with no version and a verdict with no action.
 *
 * ## Why the page never sees a rejection
 *
 * Every caller-caused condition already arrives as `ok: false` from the resolver, in one of the
 * three refusal kinds. A thrown rejection here is the platform call itself failing, which is the
 * one thing the page cannot explain further, so it becomes an `ENGINE_ERROR` failure with the
 * same fixed wording the resolver uses. The result is that `index.tsx` has exactly one response
 * shape to render and no try/catch of its own.
 */

import { invoke } from '@forge/bridge';

import type {
  GetPanelDataPayload,
  ListPullRequestsPayload,
  PanelApprovalDecisionResult,
  PanelApprovalRequestResult,
  PanelData,
  PanelFailed,
  PanelPullRequestList,
  PanelRefreshResult,
  PanelResponse,
  PanelScoreResult,
  RequestApprovalPayload,
  ResolveApprovalPayload,
  ScorePullRequestPayload,
  WorkItemPayload,
} from './types';

/** The definition keys the resolver registers, in the order the panel calls them. */
export const PANEL_DEFINITIONS = {
  getPanelData: 'getPanelData',
  refreshContract: 'refreshContract',
  listLinkedPullRequests: 'listLinkedPullRequests',
  scorePullRequest: 'scorePullRequest',
  requestApproval: 'requestApproval',
  resolveApproval: 'resolveApproval',
} as const;

/** The resolver's own `ENGINE_ERROR` wording, so a platform failure reads the same as a fault. */
const ENGINE_ERROR: PanelFailed = {
  ok: false,
  outcome: 'FAILED',
  failure: 'ENGINE_ERROR',
  message: 'The panel could not complete this action. The attempt was logged.',
};

const UNREADABLE: PanelFailed = {
  ok: false,
  outcome: 'FAILED',
  failure: 'ENGINE_ERROR',
  message: 'The panel received a response it could not read, so nothing is shown.',
};

/**
 * The resolver's answer, out of whatever `invoke` wrapped it in.
 *
 * A response is recognised only by `ok` being a boolean, which every definition sets. Anything
 * else is a fault rather than a payload with holes in it.
 */
export const readPanelResponse = <T>(response: unknown): PanelResponse<T> => {
  const value =
    response !== null && typeof response === 'object' && 'body' in response
      ? (response as { body: unknown }).body
      : response;

  return value !== null &&
    typeof value === 'object' &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
    ? (value as PanelResponse<T>)
    : UNREADABLE;
};

const call = async <T>(definition: string, payload: Record<string, unknown>): Promise<PanelResponse<T>> => {
  try {
    return readPanelResponse<T>(await invoke(definition, payload));
  } catch {
    return ENGINE_ERROR;
  }
};

/** Every call the panel makes. Each one resolves; none of them rejects. */
export interface PanelClient {
  getPanelData(payload?: GetPanelDataPayload): Promise<PanelResponse<PanelData>>;
  refreshContract(payload?: WorkItemPayload): Promise<PanelResponse<PanelRefreshResult>>;
  listLinkedPullRequests(
    payload?: ListPullRequestsPayload,
  ): Promise<PanelResponse<PanelPullRequestList>>;
  scorePullRequest(payload: ScorePullRequestPayload): Promise<PanelResponse<PanelScoreResult>>;
  requestApproval(
    payload: RequestApprovalPayload,
  ): Promise<PanelResponse<PanelApprovalRequestResult>>;
  resolveApproval(
    payload: ResolveApprovalPayload,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>>;
}

export const panelClient: PanelClient = {
  getPanelData: (payload = {}) => call<PanelData>(PANEL_DEFINITIONS.getPanelData, { ...payload }),
  refreshContract: (payload = {}) =>
    call<PanelRefreshResult>(PANEL_DEFINITIONS.refreshContract, { ...payload }),
  listLinkedPullRequests: (payload = {}) =>
    call<PanelPullRequestList>(PANEL_DEFINITIONS.listLinkedPullRequests, { ...payload }),
  scorePullRequest: (payload) =>
    call<PanelScoreResult>(PANEL_DEFINITIONS.scorePullRequest, { ...payload }),
  requestApproval: (payload) =>
    call<PanelApprovalRequestResult>(PANEL_DEFINITIONS.requestApproval, { ...payload }),
  resolveApproval: (payload) =>
    call<PanelApprovalDecisionResult>(PANEL_DEFINITIONS.resolveApproval, { ...payload }),
};

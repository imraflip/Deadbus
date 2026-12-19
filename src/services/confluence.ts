import { asUser, route, type RequestInit, type Route } from '@forge/api';
import { err, ok, type ErrResult, type Result } from '../shared/result';
import type {
  ConfluenceConnectionStatus,
  ConfluenceSpace,
  ConfluenceSpacesResult,
  IssueCallerContext,
} from '../shared/types';
import { resolveCallerRole } from './auth';
import {
  fetchIssuePermissionsAsUser,
  type IssuePermissionFetcher,
} from './jobs';

export interface ConfluenceHttpResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}

export type ConfluenceRequester = (
  path: Route,
  init?: RequestInit,
) => Promise<ConfluenceHttpResponse>;

export interface ConfluenceClientDeps {
  requestConfluence?: ConfluenceRequester;
}

export interface ConfluencePageRecord {
  id: string;
  spaceId: string;
  title: string;
  version: number;
  webUrl: string;
}

export interface CreateConfluencePageInput {
  spaceId: string;
  title: string;
  storageHtml: string;
}

export interface UpdateConfluencePageInput {
  pageId: string;
  title: string;
  storageHtml: string;
  currentVersion: number;
  versionMessage: string;
}

interface RawLinks {
  base?: unknown;
  webui?: unknown;
}

interface RawSpace {
  id?: unknown;
  key?: unknown;
  name?: unknown;
}

interface RawSpacesBody {
  results?: RawSpace[];
  _links?: RawLinks;
}

interface RawPage {
  id?: unknown;
  spaceId?: unknown;
  title?: unknown;
  status?: unknown;
  version?: { number?: unknown };
  _links?: RawLinks;
}

interface RawPagesBody {
  results?: RawPage[];
  _links?: RawLinks;
}

const NOT_CONNECTED_MESSAGE =
  'Confluence is not connected to Deadbus on this site. Use the printable view instead, or ask a site administrator to connect Confluence.';
const NO_PERMISSION_MESSAGE =
  'Confluence is not connected to Deadbus on this site, or your account does not have Confluence access. Use the printable view instead, or ask an administrator to connect Confluence and grant space access.';
const UNAVAILABLE_MESSAGE =
  'Deadbus could not reach Confluence right now. Use the printable view instead, or try again.';
const NO_SPACES_MESSAGE =
  'No Confluence spaces are available to your account. Use the printable view instead, or ask a Confluence administrator for access to a space.';

export function defaultConfluenceRequester(
  path: Route,
  init?: RequestInit,
): Promise<ConfluenceHttpResponse> {
  return asUser().requestConfluence(path, init);
}

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

/** Extracts `https://host/wiki` from a full Confluence page URL when `_links.base` is omitted. */
export function extractConfluenceBaseUrl(url: string | null | undefined): string | null {
  const raw = readText(url);
  if (!raw || !/^https?:\/\//i.test(raw)) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    return parsed.pathname.startsWith('/wiki')
      ? `${parsed.origin}/wiki`
      : parsed.origin;
  } catch {
    return null;
  }
}

export function buildConfluenceWebUrl(
  links?: RawLinks | null,
  fallbackBase?: string | null,
): string {
  const baseRaw = readText(links?.base) ?? readText(fallbackBase) ?? '';
  const base = baseRaw.replace(/\/+$/, '');
  const webui = readText(links?.webui) ?? '';
  if (!webui) {
    return base || '/wiki';
  }
  if (/^https?:\/\//i.test(webui)) {
    return webui;
  }
  const normalizedWebui = webui.startsWith('/') ? webui : `/${webui}`;
  if (base) {
    if (base.endsWith('/wiki') && normalizedWebui.startsWith('/wiki/')) {
      return `${base}${normalizedWebui.slice('/wiki'.length)}`;
    }
    return `${base}${normalizedWebui}`;
  }
  return normalizedWebui.startsWith('/wiki/')
    ? normalizedWebui
    : `/wiki${normalizedWebui}`;
}

export function classifyConfluenceError(error: unknown): {
  status: Exclude<ConfluenceConnectionStatus, 'connected'>;
  message: string;
} {
  const errObj = error as { name?: unknown; message?: unknown; status?: unknown } | null;
  const name = typeof errObj?.name === 'string' ? errObj.name : '';
  const msg = typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const httpStatus = typeof errObj?.status === 'number' ? errObj.status : null;

  if (
    name === 'RequestProductNotAllowedError' ||
    name === 'ProductEndpointNotAllowedError' ||
    name === 'NotAllowedError' ||
    /RequestProductNotAllowedError|ProductEndpointNotAllowedError|product not allowed|not installed|not connected/i.test(
      msg,
    ) ||
    httpStatus === 404
  ) {
    return { status: 'not_connected', message: NOT_CONNECTED_MESSAGE };
  }

  if (
    name === 'NeedsAuthenticationError' ||
    /NeedsAuthenticationError|NEEDS_AUTHENTICATION|unauthorized|forbidden|permission/i.test(msg) ||
    httpStatus === 401 ||
    httpStatus === 403
  ) {
    return { status: 'no_permission', message: NO_PERMISSION_MESSAGE };
  }

  return { status: 'unavailable', message: UNAVAILABLE_MESSAGE };
}

function mapWriteErrorStatus(status: number, action: 'create' | 'update' | 'read'): ErrResult {
  if (status === 401 || status === 403) {
    return err(
      'FORBIDDEN',
      action === 'read'
        ? 'You do not have permission to read that Confluence page. Use the printable view instead, or ask a Confluence administrator for space access.'
        : 'You do not have permission to create or update pages in that Confluence space. Choose another space, ask a Confluence administrator for write access, or use the printable view.',
    );
  }
  if (status === 404) {
    return err(
      'NOT_FOUND',
      action === 'read' || action === 'update'
        ? 'The linked Confluence page could not be found. It may have been deleted or moved, or Confluence may not be connected.'
        : 'That Confluence space could not be found, or Confluence is not connected on this site. Reload the spaces list or use the printable view.',
    );
  }
  if (status === 409) {
    return err(
      'CONFLICT',
      'Someone else updated this Confluence page a moment ago. Try regenerating again.',
    );
  }
  if (status === 400) {
    return err(
      'VALIDATION_ERROR',
      'Confluence rejected the clearance sheet request. Try regenerating again or use the printable view.',
    );
  }
  return err('INTERNAL_ERROR', UNAVAILABLE_MESSAGE);
}

function mapThrownToResult(error: unknown): ErrResult {
  const classified = classifyConfluenceError(error);
  if (classified.status === 'no_permission') {
    return err('FORBIDDEN', classified.message);
  }
  if (classified.status === 'not_connected') {
    return err('NOT_FOUND', classified.message);
  }
  return err('INTERNAL_ERROR', classified.message);
}

function parsePageRecord(
  raw: RawPage | null | undefined,
  fallbackBase?: string | null,
): ConfluencePageRecord | null {
  const id = readText(raw?.id);
  const spaceId = readText(raw?.spaceId);
  const title = readText(raw?.title);
  const version =
    typeof raw?.version?.number === 'number' && Number.isInteger(raw.version.number)
      ? raw.version.number
      : null;
  if (!id || !spaceId || !title || version === null) {
    return null;
  }
  return {
    id,
    spaceId,
    title,
    version,
    webUrl: buildConfluenceWebUrl(raw?._links, fallbackBase),
  };
}

/**
 * Lists global Confluence spaces accessible to the signed-in user.
 * Never throws or leaks raw API errors; classifies not-connected and permission failures cleanly.
 */
export async function listConfluenceSpaces(
  deps: ConfluenceClientDeps = {},
): Promise<ConfluenceSpacesResult> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(
      route`/wiki/api/v2/spaces?type=global&status=current&limit=50`,
      { headers: { Accept: 'application/json' } },
    );
  } catch (error: unknown) {
    const classified = classifyConfluenceError(error);
    return { status: classified.status, spaces: [], message: classified.message };
  }

  if (response.status === 401 || response.status === 403) {
    return { status: 'no_permission', spaces: [], message: NO_PERMISSION_MESSAGE };
  }
  if (response.status === 404) {
    return { status: 'not_connected', spaces: [], message: NOT_CONNECTED_MESSAGE };
  }
  if (!response.ok) {
    return { status: 'unavailable', spaces: [], message: UNAVAILABLE_MESSAGE };
  }

  const body = (await response.json()) as RawSpacesBody;
  const spaces: ConfluenceSpace[] = [];
  for (const raw of body.results ?? []) {
    const id = readText(raw.id);
    const key = readText(raw.key);
    const name = readText(raw.name);
    if (id && key && name) {
      spaces.push({ id, key, name });
    }
  }
  spaces.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  return {
    status: 'connected',
    spaces,
    message: spaces.length === 0 ? NO_SPACES_MESSAGE : null,
  };
}

export async function getConfluenceSpaceById(
  deps: ConfluenceClientDeps,
  spaceId: string,
): Promise<Result<ConfluenceSpace & { baseUrl: string | null }>> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(route`/wiki/api/v2/spaces/${spaceId}`, {
      headers: { Accept: 'application/json' },
    });
  } catch (error: unknown) {
    return mapThrownToResult(error);
  }
  if (!response.ok) {
    return mapWriteErrorStatus(response.status, 'read');
  }
  const body = (await response.json()) as RawSpace & { _links?: RawLinks };
  const id = readText(body.id);
  const key = readText(body.key);
  const name = readText(body.name);
  if (!id || !key || !name) {
    return err('INTERNAL_ERROR', UNAVAILABLE_MESSAGE);
  }
  return ok({ id, key, name, baseUrl: readText(body._links?.base) });
}

export async function findConfluencePageByTitle(
  deps: ConfluenceClientDeps,
  spaceId: string,
  title: string,
): Promise<Result<ConfluencePageRecord | null>> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(
      route`/wiki/api/v2/spaces/${spaceId}/pages?title=${title}&status=current&limit=5`,
      { headers: { Accept: 'application/json' } },
    );
  } catch (error: unknown) {
    return mapThrownToResult(error);
  }
  if (!response.ok) {
    return mapWriteErrorStatus(response.status, 'read');
  }
  const body = (await response.json()) as RawPagesBody;
  const fallbackBase = readText(body._links?.base);
  for (const candidate of body.results ?? []) {
    const parsed = parsePageRecord(candidate, fallbackBase);
    if (parsed && parsed.title === title) {
      return ok(parsed);
    }
  }
  return ok(null);
}

export async function getConfluencePage(
  deps: ConfluenceClientDeps,
  pageId: string,
  fallbackBase?: string | null,
): Promise<Result<ConfluencePageRecord>> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(route`/wiki/api/v2/pages/${pageId}`, {
      headers: { Accept: 'application/json' },
    });
  } catch (error: unknown) {
    return mapThrownToResult(error);
  }
  if (!response.ok) {
    return mapWriteErrorStatus(response.status, 'read');
  }
  const body = (await response.json()) as RawPage;
  const parsed = parsePageRecord(body, fallbackBase);
  if (!parsed) {
    return err('INTERNAL_ERROR', UNAVAILABLE_MESSAGE);
  }
  return ok(parsed);
}

/**
 * Reads a linked page, returning `null` when it is gone so the caller can
 * recreate it. A page deleted in Confluence first moves to the trash: Confluence
 * still returns it, with `status: "trashed"`, but refuses to update it. So any
 * status other than `current` counts as gone, and so does a 404 (purged or
 * moved out of reach).
 */
export async function findConfluencePageById(
  deps: ConfluenceClientDeps,
  pageId: string,
  fallbackBase?: string | null,
): Promise<Result<ConfluencePageRecord | null>> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(route`/wiki/api/v2/pages/${pageId}`, {
      headers: { Accept: 'application/json' },
    });
  } catch (error: unknown) {
    return mapThrownToResult(error);
  }
  if (response.status === 404) {
    return ok(null);
  }
  if (!response.ok) {
    return mapWriteErrorStatus(response.status, 'read');
  }
  const body = (await response.json()) as RawPage;
  if (typeof body?.status === 'string' && body.status !== 'current') {
    return ok(null);
  }
  const parsed = parsePageRecord(body, fallbackBase);
  if (!parsed) {
    return err('INTERNAL_ERROR', UNAVAILABLE_MESSAGE);
  }
  return ok(parsed);
}

export async function createConfluencePage(
  deps: ConfluenceClientDeps,
  input: CreateConfluencePageInput,
  fallbackBase?: string | null,
): Promise<Result<ConfluencePageRecord>> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        spaceId: input.spaceId,
        status: 'current',
        title: input.title,
        body: {
          representation: 'storage',
          value: input.storageHtml,
        },
      }),
    });
  } catch (error: unknown) {
    return mapThrownToResult(error);
  }
  if (!response.ok) {
    return mapWriteErrorStatus(response.status, 'create');
  }
  const body = (await response.json()) as RawPage;
  const parsed = parsePageRecord(body, fallbackBase);
  if (!parsed) {
    return err('INTERNAL_ERROR', UNAVAILABLE_MESSAGE);
  }
  return ok(parsed);
}

export async function updateConfluencePage(
  deps: ConfluenceClientDeps,
  input: UpdateConfluencePageInput,
  fallbackBase?: string | null,
): Promise<Result<ConfluencePageRecord>> {
  const request = deps.requestConfluence ?? defaultConfluenceRequester;
  let response: ConfluenceHttpResponse;
  try {
    response = await request(route`/wiki/api/v2/pages/${input.pageId}`, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: input.pageId,
        status: 'current',
        title: input.title,
        body: {
          representation: 'storage',
          value: input.storageHtml,
        },
        version: {
          number: input.currentVersion + 1,
          message: input.versionMessage,
        },
      }),
    });
  } catch (error: unknown) {
    return mapThrownToResult(error);
  }
  if (!response.ok) {
    return mapWriteErrorStatus(response.status, 'update');
  }
  const body = (await response.json()) as RawPage;
  const parsed = parsePageRecord(body, fallbackBase);
  if (!parsed) {
    return err('INTERNAL_ERROR', UNAVAILABLE_MESSAGE);
  }
  return ok(parsed);
}

export interface ListSpacesDeps extends ConfluenceClientDeps {
  fetchIssuePermissions?: IssuePermissionFetcher;
}

/**
 * Lists Confluence spaces for an authenticated Jira viewer/crew/planner.
 * Zero SQL writes; Strangers without Browse permission are refused.
 */
export async function listSpacesForCaller(
  deps: ListSpacesDeps,
  caller: IssueCallerContext,
): Promise<Result<ConfluenceSpacesResult>> {
  const roleRes = await resolveCallerRole(
    caller,
    (_projectId, accountId) =>
      (deps.fetchIssuePermissions ?? fetchIssuePermissionsAsUser)(
        caller.issueId,
        accountId,
      ),
  );
  if (!roleRes.ok) {
    return roleRes;
  }
  const result = await listConfluenceSpaces(deps);
  return ok(result);
}

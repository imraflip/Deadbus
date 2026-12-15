import { forgeSqlClient } from '../db/client';
import { ensureSchemaReady } from '../db/migrations';
import { appendEvent } from '../services/events';
import { checkGate } from '../services/gate';
import { makeErrorRef } from '../shared/errors';
import {
  gateErrorMessage,
  NOT_CONFIGURED_MESSAGE,
  type GateType,
} from '../shared/gateMessage';

export interface GateConfig {
  gate?: GateType;
}

export interface ValidatorPayload {
  issue?: {
    id?: string;
    key?: string;
  };
  configuration?: string | GateConfig;
  user?: {
    accountId?: string;
  };
  transition?: {
    from?: { id?: string };
    to?: { id?: string };
  };
}

export interface ValidatorResponse {
  result: boolean;
  errorMessage?: string;
}

export function parseGateConfig(raw: string | GateConfig | undefined): GateType | null {
  if (!raw) {
    return null;
  }
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (parsed && typeof parsed === 'object' && 'gate' in parsed) {
    const gate = (parsed as GateConfig).gate;
    if (gate === 'isolation' || gate === 'restore') {
      return gate;
    }
  }
  return null;
}

async function recordGateError(
  payload: ValidatorPayload,
  gate: GateType,
  ref: string,
  error: unknown,
): Promise<void> {
  const issueId = payload.issue?.id ?? 'unknown';
  const detail = error instanceof Error ? error.message : String(error);
  try {
    await appendEvent(forgeSqlClient, {
      // The project may be unknown when the check fails, so the work item stands in.
      siteId: `issue-${issueId}`,
      kind: 'gate_error',
      actor: payload.user?.accountId ?? 'unknown',
      payload: {
        ref,
        gate,
        issueId,
        transition: payload.transition ?? null,
        detail: detail.slice(0, 500),
      },
    });
  } catch {
    // The refusal stands even when it cannot be recorded.
  }
}

/** Runs on every gated transition. Anything but a clear yes keeps the gate closed. */
export async function validate(
  payload: ValidatorPayload = {},
): Promise<ValidatorResponse> {
  const gate = parseGateConfig(payload.configuration);
  if (!gate) {
    return { result: false, errorMessage: NOT_CONFIGURED_MESSAGE };
  }
  try {
    const issueId = payload.issue?.id;
    if (!issueId) {
      throw new Error('Jira sent no work item id.');
    }
    await ensureSchemaReady();
    const { pass, message } = await checkGate({ db: forgeSqlClient }, { issueId, gate });
    return pass ? { result: true } : { result: false, errorMessage: message ?? undefined };
  } catch (error: unknown) {
    const ref = makeErrorRef();
    await recordGateError(payload, gate, ref, error);
    return { result: false, errorMessage: gateErrorMessage(ref) };
  }
}

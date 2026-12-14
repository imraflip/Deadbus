export type GateType = 'isolation' | 'restore';

export interface GateConfig {
  gate?: GateType;
}

export interface ValidatorPayload {
  issue?: {
    id?: string;
    key?: string;
  };
  configuration?: string | GateConfig;
  config?: string | GateConfig;
}

export interface ValidatorContext {
  config?: string | GateConfig;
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

export async function validate(
  payload: ValidatorPayload = {},
  context: ValidatorContext = {},
): Promise<ValidatorResponse> {
  const rawConfig = payload.configuration ?? payload.config ?? context.config;
  const gate = parseGateConfig(rawConfig);
  const label = gate ? ` (${gate})` : '';
  return {
    result: false,
    errorMessage: `Deadbus work gate${label}: transition blocked for verification.`,
  };
}

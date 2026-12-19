import {
  compareIds,
  DEVICE_TYPES,
  type DeviceType,
  type NetworkDevice,
  type NetworkLink,
  type SwitchState,
} from '../engine/types';

export interface CsvRowError {
  row: number;
  message: string;
}

export interface ParsedCsvDevice extends NetworkDevice {
  id: string;
  type: DeviceType;
  name: string;
  normalState: SwitchState;
  state: SwitchState;
  canSelfClose: boolean;
}

export interface ParsedCsvLink extends NetworkLink {
  id: string;
  from: string;
  to: string;
  kind: 'cable';
}

export type CsvParseResult =
  | {
      ok: true;
      devices: ParsedCsvDevice[];
      links: ParsedCsvLink[];
    }
  | {
      ok: false;
      errors: CsvRowError[];
    };

export const SAMPLE_NETWORK_CSV = `id,type,name,normal_state
UTIL-1,utility_feed,Utility Feed,closed
CB-1,circuit_breaker,Main Breaker CB-1,closed
BUS-A,bus,Main Bus A,closed
CB-F1,circuit_breaker,Feeder 1 Breaker,closed
F1,bus,Feeder F1,closed

from,to
UTIL-1,CB-1
CB-1,BUS-A
BUS-A,CB-F1
CB-F1,F1`;

const DEVICE_TYPE_SET: ReadonlySet<string> = new Set(DEVICE_TYPES);

function parseCsvLine(line: string): { cells: string[]; unclosedQuote: boolean } {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else if (ch === '"' && current.length === 0) {
      inQuotes = true;
    } else {
      current += ch;
    }
  }

  cells.push(current.trim());
  return { cells, unclosedQuote: inQuotes };
}

function isDevicesHeader(cells: readonly string[]): {
  matched: boolean;
  hasCanSelfClose: boolean;
} {
  const lower = cells.map((c) => c.toLowerCase());
  if (
    lower.length === 4 &&
    lower[0] === 'id' &&
    lower[1] === 'type' &&
    lower[2] === 'name' &&
    lower[3] === 'normal_state'
  ) {
    return { matched: true, hasCanSelfClose: false };
  }
  if (
    lower.length === 5 &&
    lower[0] === 'id' &&
    lower[1] === 'type' &&
    lower[2] === 'name' &&
    lower[3] === 'normal_state' &&
    lower[4] === 'can_self_close'
  ) {
    return { matched: true, hasCanSelfClose: true };
  }
  return { matched: false, hasCanSelfClose: false };
}

function isLinksHeader(cells: readonly string[]): boolean {
  const lower = cells.map((c) => c.toLowerCase());
  return lower.length === 2 && lower[0] === 'from' && lower[1] === 'to';
}

function isSectionBanner(cells: readonly string[], name: 'devices' | 'links'): boolean {
  if (cells.length !== 1) return false;
  const cleaned = cells[0]!.toLowerCase().replace(/^\[|\]$/g, '').trim();
  return cleaned === name;
}

function makeCsvLinkId(
  existingUpper: Set<string>,
  fromId: string,
  toId: string,
): string {
  const [first, second] =
    compareIds(fromId, toId) <= 0 ? [fromId, toId] : [toId, fromId];
  const cleanFirst =
    first.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 26) || 'A';
  const cleanSecond =
    second.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 26) || 'B';
  const base = `L-${cleanFirst}-${cleanSecond}`;
  if (!existingUpper.has(base)) {
    existingUpper.add(base);
    return base;
  }
  let suffix = 2;
  while (existingUpper.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  const id = `${base}-${suffix}`;
  existingUpper.add(id);
  return id;
}

export function parseNetworkCsv(rawText: string): CsvParseResult {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.trim().length === 0) {
    return {
      ok: false,
      errors: [
        {
          row: 1,
          message:
            'Paste CSV rows with a devices header (id,type,name,normal_state) and a links header (from,to).',
        },
      ],
    };
  }

  const lines = normalized.split('\n');
  const errors: CsvRowError[] = [];

  type Section = 'none' | 'devices' | 'links';
  let section: Section = 'none';
  let sawDevicesHeader = false;
  let sawLinksHeader = false;
  let devicesHeaderHasSelfClose = false;
  let devicesHeaderRow = 1;

  const seenDeviceIdsUpper = new Set<string>();
  const knownDeviceIds = new Set<string>();
  const seenLinkPairs = new Set<string>();
  const usedLinkIdsUpper = new Set<string>();

  const devices: ParsedCsvDevice[] = [];
  const links: ParsedCsvLink[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const row = i + 1;
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0) {
      continue;
    }

    const { cells, unclosedQuote } = parseCsvLine(rawLine);
    if (unclosedQuote) {
      errors.push({ row, message: 'Unclosed quotation mark.' });
      continue;
    }

    if (isSectionBanner(cells, 'devices')) {
      continue;
    }
    if (isSectionBanner(cells, 'links')) {
      continue;
    }

    const devHeader = isDevicesHeader(cells);
    if (devHeader.matched) {
      if (sawDevicesHeader) {
        errors.push({ row, message: 'Duplicate devices header.' });
      } else {
        sawDevicesHeader = true;
        devicesHeaderHasSelfClose = devHeader.hasCanSelfClose;
        devicesHeaderRow = row;
      }
      section = 'devices';
      continue;
    }

    if (isLinksHeader(cells)) {
      if (sawLinksHeader) {
        errors.push({ row, message: 'Duplicate links header.' });
      } else {
        sawLinksHeader = true;
      }
      section = 'links';
      continue;
    }

    if (section === 'none') {
      errors.push({
        row,
        message: 'Expected devices header "id,type,name,normal_state".',
      });
      continue;
    }

    if (section === 'devices') {
      const minCols = 4;
      const maxCols = 5;
      if (cells.length < minCols || cells.length > maxCols) {
        const expectedDesc = devicesHeaderHasSelfClose
          ? '4 or 5 columns (id,type,name,normal_state[,can_self_close])'
          : '4 columns (id,type,name,normal_state)';
        errors.push({
          row,
          message: `Expected ${expectedDesc}, found ${cells.length}.`,
        });
        continue;
      }

      const id = cells[0]!;
      const rawType = cells[1]!;
      const name = cells[2]!;
      const rawState = cells[3]!.toLowerCase();
      const rawSelfClose = cells.length === 5 ? cells[4]!.toLowerCase() : '';

      let rowHasError = false;

      if (id.length === 0 || id.length > 64) {
        errors.push({
          row,
          message: 'Device ID is required (1 to 64 characters).',
        });
        rowHasError = true;
      } else {
        const idUpper = id.toUpperCase();
        if (seenDeviceIdsUpper.has(idUpper)) {
          errors.push({
            row,
            message: `Duplicate device ID "${id}".`,
          });
          rowHasError = true;
        } else {
          seenDeviceIdsUpper.add(idUpper);
          knownDeviceIds.add(id);
        }
      }

      if (!DEVICE_TYPE_SET.has(rawType)) {
        errors.push({
          row,
          message: `Unknown device type "${rawType}".`,
        });
        rowHasError = true;
      }

      if (name.length === 0 || name.length > 128) {
        errors.push({
          row,
          message: `Device "${id || `row ${row}`}" needs a name of 1 to 128 characters in the name column.`,
        });
        rowHasError = true;
      }

      if (rawState !== 'open' && rawState !== 'closed') {
        errors.push({
          row,
          message: `Invalid normal_state "${cells[3]!}" for device "${id || `row ${row}`}". Use "open" or "closed".`,
        });
        rowHasError = true;
      }

      let parsedSelfClose = false;
      if (rawSelfClose.length > 0) {
        if (rawSelfClose === 'true') {
          parsedSelfClose = true;
        } else if (rawSelfClose === 'false') {
          parsedSelfClose = false;
        } else {
          errors.push({
            row,
            message: `Invalid can_self_close "${cells[4]!}" for device "${id || `row ${row}`}". Use "true" or "false".`,
          });
          rowHasError = true;
        }
      }

      if (!rowHasError) {
        const deviceType = rawType as DeviceType;
        const normalState = rawState as SwitchState;
        const canSelfClose =
          deviceType === 'ats'
            ? true
            : deviceType === 'generator'
              ? parsedSelfClose
              : false;

        devices.push({
          id,
          type: deviceType,
          name,
          normalState,
          state: normalState,
          canSelfClose,
        });
      }
      continue;
    }

    // section === 'links'
    if (cells.length !== 2) {
      errors.push({
        row,
        message: `Expected 2 columns (from,to), found ${cells.length}.`,
      });
      continue;
    }

    const from = cells[0]!;
    const to = cells[1]!;

    if (from.length === 0 || to.length === 0) {
      errors.push({
        row,
        message: 'Link requires both "from" and "to" device IDs.',
      });
      continue;
    }

    let linkRowHasError = false;
    if (!knownDeviceIds.has(from)) {
      errors.push({
        row,
        message: `Link references missing device "${from}".`,
      });
      linkRowHasError = true;
    }
    if (!knownDeviceIds.has(to)) {
      errors.push({
        row,
        message: `Link references missing device "${to}".`,
      });
      linkRowHasError = true;
    }
    if (!linkRowHasError && from === to) {
      errors.push({
        row,
        message: `Link cannot connect device "${from}" to itself.`,
      });
      linkRowHasError = true;
    }

    if (!linkRowHasError) {
      const pairKey =
        compareIds(from, to) <= 0 ? `${from}\0${to}` : `${to}\0${from}`;
      if (seenLinkPairs.has(pairKey)) {
        errors.push({
          row,
          message: `Duplicate link between "${from}" and "${to}".`,
        });
        linkRowHasError = true;
      } else {
        seenLinkPairs.add(pairKey);
      }
    }

    if (!linkRowHasError) {
      links.push({
        id: makeCsvLinkId(usedLinkIdsUpper, from, to),
        from,
        to,
        kind: 'cable',
      });
    }
  }

  if (!sawDevicesHeader) {
    errors.unshift({
      row: 1,
      message: 'Missing devices header "id,type,name,normal_state".',
    });
  } else if (devices.length === 0 && errors.length === 0) {
    errors.push({
      row: devicesHeaderRow,
      message: 'At least one device row is required.',
    });
  }

  if (!sawLinksHeader) {
    errors.push({
      row: lines.length,
      message: 'Missing links header "from,to".',
    });
  }

  if (errors.length > 0) {
    errors.sort((a, b) => a.row - b.row);
    return { ok: false, errors };
  }

  return { ok: true, devices, links };
}

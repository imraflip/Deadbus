import AxeBuilder from '@axe-core/playwright';
import { expect, type Frame, type Page } from '@playwright/test';

export interface AxeViolationSummary {
  id: string;
  impact: string | null | undefined;
  help: string;
  nodes: string[];
}

async function buildFrameChain(page: Page, frame: Frame): Promise<string[]> {
  const chain: Frame[] = [];
  let cursor: Frame | null = frame;
  while (cursor && cursor !== page.mainFrame()) {
    chain.unshift(cursor);
    cursor = cursor.parentFrame();
  }
  const selectors: string[] = [];
  for (let i = 0; i < chain.length; i += 1) {
    const f = chain[i]!;
    const el = await f.frameElement();
    const token = `deadbus-axe-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`;
    await el.evaluate((node, val) => {
      node.setAttribute('data-deadbus-axe-target', val);
    }, token);
    selectors.push(`iframe[data-deadbus-axe-target="${token}"]`);
  }
  return selectors;
}

async function clearFrameChain(page: Page, frame: Frame): Promise<void> {
  let cursor: Frame | null = frame;
  while (cursor && cursor !== page.mainFrame()) {
    try {
      const el = await cursor.frameElement();
      await el.evaluate((node) => {
        node.removeAttribute('data-deadbus-axe-target');
      });
    } catch {
      // Ignore detached frames during cleanup.
    }
    cursor = cursor.parentFrame();
  }
}

/**
 * Runs @axe-core/playwright against a single Deadbus Custom UI iframe with zero
 * disabled rules and asserts zero accessibility violations (contrast, labels, ARIA).
 */
export async function expectFrameAxeClean(
  page: Page,
  frame: Frame,
  label: string,
): Promise<void> {
  const frameSelectors = await buildFrameChain(page, frame);
  try {
    const firstFrame = frameSelectors[0];
    if (!firstFrame) {
      throw new Error(`Expected iframe target for ${label}`);
    }
    const rest = frameSelectors.slice(1);
    const fromFrames: [string, string, ...string[]] =
      rest.length > 0
        ? [firstFrame, rest[0]!, ...rest.slice(1), 'html']
        : [firstFrame, 'html'];
    const results = await new AxeBuilder({ page })
      .include({ fromFrames })
      .analyze();

    const violations: AxeViolationSummary[] = results.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.map(
        (n) =>
          `${n.target.join(' ')} :: ${n.failureSummary?.replace(/\s+/g, ' ').trim() ?? ''}`,
      ),
    }));

    if (violations.length > 0) {
      console.error(
        `[axe violations] ${label}:\n${JSON.stringify(violations, null, 2)}`,
      );
    } else {
      console.info(
        `[axe ok] ${label} (${results.passes.length} rules checked, 0 violations)`,
      );
    }

    expect(
      violations,
      `axe-core violations on ${label}: ${JSON.stringify(violations, null, 2)}`,
    ).toEqual([]);
  } finally {
    await clearFrameChain(page, frame);
  }
}

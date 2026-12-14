import path from 'node:path';
import type { Locator, Page, Response } from 'playwright-core';
import { z } from 'zod';
import { takeScreenshot } from '../browser/screenshot.js';
import { diffRows, findText, rowKey, snapshot, type Row } from '../flow/inspect.js';
import { mediaTileCentre, mediaTiles } from '../flow/media.js';
import { sleep } from '../flow/ui.js';
import { FlowError } from '../lib/errors.js';
import { defineTool } from '../server/tool.js';

const REGIONS = ['all', 'right', 'bottom-right', 'left'] as const;
const MAX_WATCHED_REQUESTS = 80;
const STATIC_ASSET_RE = /\.(js|css|woff2?|png|svg|ico)(\?|$)/;

type InspectAction = 'none' | 'click' | 'hover' | 'press' | 'type' | 'goto';
type PointerAction = 'click' | 'hover' | 'type';

interface NetworkWatcher {
  requests: string[];
  detach: () => void;
}

export function formatWatchedResponse(res: Pick<Response, 'request' | 'status' | 'headers'>): string | undefined {
  const req = res.request();
  const type = res.headers()['content-type'] ?? '';
  if (STATIC_ASSET_RE.test(req.url()) && !type.startsWith('video/')) return undefined;
  return `${req.method()} ${res.status()} ${type.split(';')[0] ?? ''} ${req.url().slice(0, 220)}`;
}

export function attachNetworkWatcher(page: Pick<Page, 'on' | 'off'>, enabled: boolean): NetworkWatcher {
  const requests: string[] = [];
  if (!enabled) return { requests, detach: () => undefined };
  const onResponse = (res: Response): void => {
    if (requests.length >= MAX_WATCHED_REQUESTS) return;
    const entry = formatWatchedResponse(res);
    if (entry) requests.push(entry);
  };
  page.on('response', onResponse);
  return { requests, detach: () => page.off('response', onResponse) };
}

// Buttons/menu items by text first, then aria-label (icon-only buttons), then any text node
async function byTextOrLabel(page: Page, pattern: string): Promise<Locator> {
  const re = new RegExp(pattern);
  const byText = page
    .locator(
      'button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="textbox"], textarea, a[href]',
    )
    .filter({ hasText: re })
    .first();
  if ((await byText.count()) > 0) return byText;
  const byLabel = page.getByLabel(re).first();
  if ((await byLabel.count()) > 0) return byLabel;
  return page.getByText(re).first();
}

async function actAtCoordinates(page: Page, action: PointerAction, x: number, y: number): Promise<void> {
  if (action === 'hover') await page.mouse.move(x, y);
  else await page.mouse.click(x, y);
}

async function actOnMediaTile(page: Page, action: PointerAction, target: string, before: Row[]): Promise<void> {
  // Grid <video> elements are lazy (preload=none, not "visible" to Playwright): act on the tile's centre instead
  const ref = target.slice(6);
  const tile = (await mediaTiles(page)).find((t) => t.title === ref || t.url.endsWith(ref));
  const centre = tile ? await mediaTileCentre(page, tile.url) : null;
  if (!centre) {
    throw new FlowError('UI_NOT_FOUND', `no media tile for ${target}`, { rows: before.slice(0, 50).map(rowKey) });
  }
  await actAtCoordinates(page, action, centre.x, centre.y);
}

async function actOnElement(page: Page, action: PointerAction, target: string, before: Row[]): Promise<void> {
  const candidate = await byTextOrLabel(page, target);
  if ((await candidate.count()) === 0) {
    throw new FlowError('UI_NOT_FOUND', `no element matches ${target}`, { rows: before.slice(0, 50).map(rowKey) });
  }
  if (action === 'hover') await candidate.hover({ timeout: 10_000 });
  else await candidate.click({ timeout: 10_000 });
}

async function performPointerAndTypeAction(
  page: Page,
  args: {
    action: PointerAction;
    target?: string | undefined;
    at?: [number, number] | undefined;
    text?: string | undefined;
  },
  before: Row[],
): Promise<void> {
  if (args.at) {
    await actAtCoordinates(page, args.action, args.at[0], args.at[1]);
  } else if (args.action !== 'type' || args.target) {
    if (!args.target) throw new FlowError('UI_NOT_FOUND', `action=${args.action} needs target or at`);
    if (args.target.startsWith('media:')) await actOnMediaTile(page, args.action, args.target, before);
    else await actOnElement(page, args.action, args.target, before);
  }
  if (args.action === 'type') {
    if (!args.text) throw new FlowError('UI_NOT_FOUND', 'action=type needs text');
    await page.keyboard.type(args.text, { delay: 10 });
  }
}

async function performInspectAction(
  page: Page,
  args: {
    action: InspectAction;
    url?: string | undefined;
    key?: string | undefined;
    target?: string | undefined;
    at?: [number, number] | undefined;
    text?: string | undefined;
  },
  before: Row[],
): Promise<void> {
  if (args.action === 'none') return;
  if (args.action === 'goto') {
    if (!args.url) throw new FlowError('UI_NOT_FOUND', 'action=goto needs url');
    await page.goto(args.url, { waitUntil: 'domcontentloaded' });
    return;
  }
  if (args.action === 'press') {
    if (!args.key) throw new FlowError('UI_NOT_FOUND', 'action=press needs key');
    await page.keyboard.press(args.key);
    return;
  }
  await performPointerAndTypeAction(page, { ...args, action: args.action }, before);
}

export const inspect = defineTool({
  name: 'flow_inspect',
  title: 'Inspect the Flow UI',
  description:
    'Snapshot interactive elements, optionally perform one action (click/hover a button matched by text or aria-label regex, ' +
    'press a key, or navigate), then return the elements that appeared/disappeared. This is how selectors are discovered ' +
    'when Flow changes its UI; paste the rows into a bug report. Never generates anything.',
  input: {
    action: z.enum(['none', 'click', 'hover', 'press', 'type', 'goto']).default('none'),
    text: z.string().optional().describe('Text to type for action=type (after clicking target/at if given)'),
    target: z
      .string()
      .optional()
      .describe(
        'Regex matched against button/menu item text and aria-label (for click/hover), or "media:<tile title>" to target a media tile',
      ),
    at: z
      .tuple([z.number(), z.number()])
      .optional()
      .describe('Viewport coordinates [x, y] to click/hover instead of a target (from a previous row @x,y)'),
    key: z.string().optional().describe('Key to press for action=press, e.g. Escape'),
    url: z.url().optional().describe('URL for action=goto'),
    find: z.string().optional().describe('Regex over visible text nodes; matches are returned with their position'),
    region: z.enum(REGIONS).default('all').describe('Restrict rows to a viewport region'),
    media: z.boolean().default(false).describe('Also list the project grid tiles (index, kind, title)'),
    watch_network: z
      .boolean()
      .default(false)
      .describe('Record network requests made during the action and settle window (method, status, type, URL)'),
    screenshot: z.boolean().default(false),
    settle_ms: z
      .number()
      .int()
      .min(0)
      .max(15000)
      .default(1500)
      .describe('Wait after the action before the second snapshot'),
  },
  output: {
    url: z.string(),
    before_count: z.number(),
    added: z.array(z.string()),
    removed: z.array(z.string()),
    rows: z.array(z.string()).describe('All rows in the region after the action (capped at 300)'),
    matches: z.array(z.string()).optional(),
    media: z.array(z.string()).optional().describe('index|kind|title for each grid tile, newest first'),
    requests: z.array(z.string()).optional().describe('METHOD status content-type URL (capped at 80)'),
    screenshot: z.string().optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async run(ctx, args) {
    const page = await ctx.session.ensureConnected();
    const watcher = attachNetworkWatcher(page, args.watch_network);
    let before: Row[];
    try {
      before = await snapshot(page, args.region);
      await performInspectAction(page, args, before);
      await sleep(args.settle_ms);
    } finally {
      watcher.detach();
    }
    const after = await snapshot(page, args.region);
    const { added, removed } = diffRows(before, after);
    const matches = args.find
      ? (await findText(page, args.find, args.region)).map((m) => `${m.tag}|${m.text}|@${m.x},${m.y} ${m.w}x${m.h}`)
      : undefined;
    const media = args.media ? (await mediaTiles(page)).map((t) => `${t.index}|${t.kind}|${t.title}`) : undefined;
    const screenshot = args.screenshot
      ? ((await takeScreenshot(page, path.join(ctx.config.stateDir, 'screenshots'), `inspect-${args.action}`)) ??
        undefined)
      : undefined;
    return {
      url: page.url(),
      before_count: before.length,
      added,
      removed,
      rows: after.slice(0, 300).map(rowKey),
      ...(matches ? { matches } : {}),
      ...(media ? { media } : {}),
      ...(args.watch_network ? { requests: watcher.requests } : {}),
      ...(screenshot ? { screenshot } : {}),
    };
  },
});

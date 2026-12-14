import { EventEmitter } from 'node:events';
import type { Page, Response } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { attachNetworkWatcher, formatWatchedResponse } from '../../src/tools/inspect.js';

function fakeResponse(
  url: string,
  contentType: string,
  status = 200,
  method = 'GET',
): Pick<Response, 'request' | 'status' | 'headers'> {
  return {
    request: () => ({ url: () => url, method: () => method }) as ReturnType<Response['request']>,
    status: () => status,
    headers: () => (contentType ? { 'content-type': contentType } : {}),
  };
}

describe('inspect network watcher', () => {
  it('skips static assets unless content-type is video/*', () => {
    expect(
      formatWatchedResponse(fakeResponse('https://flow.google.com/app.js?v=1', 'application/javascript')),
    ).toBeUndefined();
    expect(formatWatchedResponse(fakeResponse('https://flow.google.com/thumb.png', 'image/png'))).toBeUndefined();
    expect(formatWatchedResponse(fakeResponse('https://flow.google.com/clip.png', 'video/mp4', 206))).toBe(
      'GET 206 video/mp4 https://flow.google.com/clip.png',
    );
    expect(
      formatWatchedResponse(
        fakeResponse('https://flow.google.com/api/gen', 'application/json; charset=utf-8', 200, 'POST'),
      ),
    ).toBe('POST 200 application/json https://flow.google.com/api/gen');
  });

  it('attaches and detaches cleanly and caps captured requests at 80', () => {
    const emitter = new EventEmitter();
    const page = emitter as unknown as Pick<Page, 'on' | 'off'>;
    const watcher = attachNetworkWatcher(page, true);
    expect(emitter.listenerCount('response')).toBe(1);

    for (let i = 0; i < 90; i++) {
      emitter.emit('response', fakeResponse(`https://flow.google.com/rpc/${i}`, 'application/json'));
    }
    expect(watcher.requests).toHaveLength(80);

    watcher.detach();
    expect(emitter.listenerCount('response')).toBe(0);
  });

  it('is a no-op when watch_network is disabled', () => {
    const emitter = new EventEmitter();
    const watcher = attachNetworkWatcher(emitter as unknown as Pick<Page, 'on' | 'off'>, false);
    expect(emitter.listenerCount('response')).toBe(0);
    watcher.detach();
    expect(watcher.requests).toEqual([]);
  });
});

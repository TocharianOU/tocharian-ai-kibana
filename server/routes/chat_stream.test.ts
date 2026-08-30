/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */

import { Subject } from 'rxjs';
import { KEEPALIVE_MS, streamRun } from './chat';

describe('run stream', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('sends an empty line while nothing happens, and stops when the client leaves', () => {
    const aborted$ = new Subject<void>();
    const unsub = jest.fn();
    const stream = streamRun(() => unsub, aborted$);
    const write = jest.spyOn(stream, 'write');
    jest.advanceTimersByTime(KEEPALIVE_MS * 3);
    expect(write.mock.calls.map((c) => c[0])).toEqual(['\n', '\n', '\n']);
    aborted$.next();
    expect(unsub).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('leaves no timer when the run is on another instance', () => {
    streamRun(() => undefined, new Subject<void>());
    expect(jest.getTimerCount()).toBe(0);
  });
});

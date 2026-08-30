// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0

import { fitHeight } from './available_height';

describe('fitHeight', () => {
  it('reaches from the top of the element to the bottom of the visible area', () => {
    expect(fitHeight(96, 0, 1050)).toBe(954);
  });

  it('gives the same height however far the page is scrolled', () => {
    expect(fitHeight(36, 60, 1050)).toBe(954);
  });

  it('rounds down: half a pixel too much already adds a scroll bar', () => {
    expect(fitHeight(96.4, 0, 1050)).toBe(953);
  });

  it('never gets too small to use', () => {
    expect(fitHeight(900, 0, 1050)).toBe(480);
  });
});

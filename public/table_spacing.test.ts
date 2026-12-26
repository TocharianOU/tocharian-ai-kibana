// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0

import { separateTables } from './table_spacing';

describe('separateTables', () => {
  it('puts a blank line between a title and the table right under it', () => {
    expect(separateTables('**Top SSH brute-forcers** [E1]\n| IP | Attempts |\n|---|---|\n| 192.0.2.4 | 928 |')).toBe(
      '**Top SSH brute-forcers** [E1]\n\n| IP | Attempts |\n|---|---|\n| 192.0.2.4 | 928 |'
    );
  });

  it('knows separators with alignment and without outer pipes', () => {
    expect(separateTables('Hosts:\nhost | cpu\n:--- | ---:\na | 1')).toBe('Hosts:\n\nhost | cpu\n:--- | ---:\na | 1');
    expect(separateTables('Hosts:\n| host | cpu |\n| :--- | ---: |')).toBe('Hosts:\n\n| host | cpu |\n| :--- | ---: |');
  });

  it('leaves a table alone that already has a blank line, starts the text, or continues', () => {
    const ok = 'Title\n\n| a | b |\n|---|---|\n| 1 | 2 |';
    expect(separateTables(ok)).toBe(ok);
    expect(separateTables('| a | b |\n|---|---|')).toBe('| a | b |\n|---|---|');
  });

  it('does not touch text with pipes that is not a table', () => {
    expect(separateTables('Run `a | b`\n| not a header')).toBe('Run `a | b`\n| not a header');
  });
});

// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0

import { unsupportedText } from './unsupported';

describe('unsupportedText', () => {
  it('takes the plain label, as a list item and after a warning sign', () => {
    expect(unsupportedText('UNSUPPORTED: the source IPs')).toBe('the source IPs');
    expect(unsupportedText('- UNSUPPORTED: the source IPs')).toBe('the source IPs');
    expect(unsupportedText('⚠ Unsupported: the source IPs')).toBe('the source IPs');
    expect(unsupportedText('无依据：来源 IP')).toBe('来源 IP');
  });

  it('takes the label in bold, with the colon inside or outside', () => {
    expect(unsupportedText('**UNSUPPORTED:** Source IPs of the scan alerts')).toBe('Source IPs of the scan alerts');
    expect(unsupportedText('**UNSUPPORTED**: Source IPs of the scan alerts')).toBe('Source IPs of the scan alerts');
  });

  it('leaves other lines alone', () => {
    expect(unsupportedText('The answer is supported by E1.')).toBeNull();
    expect(unsupportedText('**Unsupported claims** are listed below')).toBeNull();
    expect(unsupportedText('*emphasis*: UNSUPPORTED: not at the start')).toBeNull();
  });
});

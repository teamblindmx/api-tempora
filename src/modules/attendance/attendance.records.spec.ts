import { describe, expect, it } from 'vitest';
import { capped } from './attendance.records.js';

describe('capped', () => {
  it('no avisa nada si cabe todo', () => {
    expect(capped([1, 2, 3], 3)).toEqual({ rows: [1, 2, 3], hasMore: false });
    expect(capped([], 3)).toEqual({ rows: [], hasMore: false });
  });

  it('con una fila de más devuelve el tope y avisa que quedaron otras', () => {
    expect(capped([1, 2, 3, 4], 3)).toEqual({ rows: [1, 2, 3], hasMore: true });
  });
});

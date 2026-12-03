import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLookalike } from './lookalike.js';

test('isLookalike flags a different address with the same first and last 4 characters', () => {
  assert.equal(isLookalike('GABCD1111WXYZ', 'GABCD2222WXYZ'), true);
  assert.equal(isLookalike('GABCD1111WXYZ', 'GABCD1111WXYZ'), false);
  assert.equal(isLookalike('GABCD1111WXYZ', 'GQRST1111WXYZ'), false);
});

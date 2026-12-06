import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLookalike } from './lookalike.js';

test('isLookalike: different address with the same 4 characters after G and the same last 4', () => {
  assert.equal(isLookalike('GABCD1111WXYZ', 'GABCD2222WXYZ'), true);
});

test('isLookalike: identical address is not a lookalike', () => {
  assert.equal(isLookalike('GABCD1111WXYZ', 'GABCD1111WXYZ'), false);
});

test('isLookalike: differs only in the prefix', () => {
  assert.equal(isLookalike('GABCD1111WXYZ', 'GABCE1111WXYZ'), false);
});

test('isLookalike: differs only in the suffix', () => {
  assert.equal(isLookalike('GABCD1111WXYZ', 'GABCD1111WXYA'), false);
});

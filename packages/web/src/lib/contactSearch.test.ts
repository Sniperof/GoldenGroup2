import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesContactSearch } from './contactSearch.js';

const names = ['عمر قاطرجي'];
const numbers = ['0991399274', '0112223344', '6612345'];
const found = (query: string) => matchesContactSearch(query, names, numbers);

test('finds a contact by any of its numbers, not the main one only', () => {
  assert.ok(found('0991399274'));
  assert.ok(found('0112223344'));
  assert.ok(found('6612345'));
  assert.ok(!found('0991399275'));
});

test('accepts Arabic digits, spaces, marks and the country code', () => {
  for (const query of ['٠٩٩١٣٩٩٢٧٤', '۰۹۹۱۳۹۹۲۷۴', ' 0991 399 274 ', '0991-399-274', '‎0991399274‏',
    '+963991399274', '+963 991 399 274', '00963991399274', '963991399274', '991399274']) assert.ok(found(query), query);
});

test('finds by part of a number while typing', () => {
  for (const query of ['0', '09', '0991', '399', '9274']) assert.ok(found(query), query);
  assert.ok(!found('0399'), 'a leading zero means the start of the number');
});

test('a number saved without its zero is still found', () => {
  assert.ok(matchesContactSearch('0991399274', [], ['991399274']));
});

test('name search is unchanged, and an empty number never matches', () => {
  assert.ok(found('قاطرجي'));
  assert.ok(found(' عمر '));
  assert.ok(!found('خالد'));
  assert.ok(found('   '));
  assert.ok(!matchesContactSearch('09', ['عمر'], ['', null, undefined]));
});

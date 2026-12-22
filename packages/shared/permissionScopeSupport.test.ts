import assert from 'node:assert/strict';
import test from 'node:test';
import { SCOPE_SUPPORT_GROUPS, isScopeSupported, scopeSupport } from './permissionScopeSupport.js';

test('each permission is recorded once', () => {
  const keys = SCOPE_SUPPORT_GROUPS.flatMap(group => group.keys);
  assert.equal(new Set(keys).size, keys.length);
});

test('ASSIGNED is supported only where the code limits to the user\'s own records', () => {
  assert.equal(isScopeSupported('clients.view_list', 'ASSIGNED'), true);
  assert.equal(isScopeSupported('tasks.demo.view', 'ASSIGNED'), false); // the table shows the whole branch
  assert.equal(isScopeSupported('jobs.training.view_list', 'ASSIGNED'), false); // the policy always refuses it
  assert.equal(isScopeSupported('planning.schedule.appear', 'ASSIGNED'), false);
  assert.equal(isScopeSupported('some.new_key', 'ASSIGNED'), false);
  assert.equal(scopeSupport('some.new_key', 'ASSIGNED'), 'unlisted');
});

test('BRANCH stays available except on company-wide keys, and office recording refuses GLOBAL', () => {
  assert.equal(isScopeSupported('tasks.demo.view', 'BRANCH'), true);
  assert.equal(isScopeSupported('some.new_key', 'BRANCH'), true);
  assert.equal(isScopeSupported('spare_parts.manage', 'BRANCH'), false);
  assert.equal(isScopeSupported('clients.view_list', 'GLOBAL'), true);
  assert.equal(isScopeSupported('tasks.results.record_office', 'GLOBAL'), false);
});

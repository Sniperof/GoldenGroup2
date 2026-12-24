import test from 'node:test';
import assert from 'node:assert/strict';
import { countOpenFaults } from './maintenanceProblemOutcome.js';

test('only repaired and cancelled faults let a maintenance be done', () => {
  assert.equal(countOpenFaults({}), 0);
  assert.equal(countOpenFaults({ resolved: 2, resolved_at_intake: 1, cancelled: 1 }), 0);
  assert.equal(countOpenFaults({ resolved: 1, reported: 1, confirmed: 1, deferred: 2, unresolvable_field: 1 }), 5);
});

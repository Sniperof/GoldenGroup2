import assert from 'node:assert/strict';
import test from 'node:test';
import { bookableContactTasks, pickPrimaryItem, visibleContactTasks } from './contactTasks';

const cancelled = { id: 1, openTaskStatus: 'cancelled' };
const waiting = { id: 2, openTaskStatus: 'in_scheduling' };
const scheduled = { id: 3, openTaskStatus: 'scheduled' };

test('a cancelled task leaves the card and the booking while another remains', () => {
  assert.deepEqual(visibleContactTasks([cancelled, waiting]), [waiting]);
  assert.deepEqual(bookableContactTasks([cancelled, waiting, scheduled]), [waiting]);
  assert.equal(pickPrimaryItem([cancelled, waiting]), waiting);
});

test('a contact whose only task was cancelled still shows it, with nothing to book', () => {
  assert.deepEqual(visibleContactTasks([cancelled]), [cancelled]);
  assert.deepEqual(bookableContactTasks([cancelled]), []);
  assert.equal(pickPrimaryItem([cancelled]), cancelled);
});

test('a task with no status, from older data, is still bookable', () => {
  assert.equal(bookableContactTasks([{ openTaskStatus: null }]).length, 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { scheduledTransferMessage, teamsHoldingEmployee } from './employeeScheduleGuard.js';

test('F7: every team of the given days that holds the employee, in any slot', () => {
  const days = [
    { date: '2099-03-01', teams: [
      { key: 'team_0', teamType: 'standard', members: { supervisor: [10], technician: [11] } },
      { key: 'team_1', teamType: 'standard', members: { supervisor: [12], telemarketers: [11, 20] } },
    ] },
    { date: '2099-03-02', teams: [{ key: 'team_0', teamType: 'standard', members: { supervisor: [13] } }] },
  ];
  assert.deepEqual(
    teamsHoldingEmployee(days, 11).map(({ date, team }) => `${date}/${team.key}`),
    ['2099-03-01/team_0', '2099-03-01/team_1'],
  );
  assert.deepEqual(teamsHoldingEmployee(days, 99), []);
});

test('F7: the refusal names the teams and dates, and counts the rest', () => {
  const one = scheduledTransferMessage([{ date: '2099-03-01', teamKey: 'team_0', teamLabel: 'فريق سامر' }]);
  assert.match(one, /فريق سامر بتاريخ 2099-03-01/);
  assert.match(one, /أخرجه من هذه الفرق أولاً، أو انقله بعد انقضاء أيامها/);

  const many = scheduledTransferMessage(Array.from({ length: 7 }, (_, i) => ({
    date: `2099-03-0${i + 1}`, teamKey: 'team_0', teamLabel: 'فريق سامر',
  })));
  assert.match(many, /2099-03-05 و2 غيرها\./);
  assert.doesNotMatch(many, /2099-03-06/);
});

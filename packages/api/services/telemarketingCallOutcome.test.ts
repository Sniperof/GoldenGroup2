import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isFollowUpOutcomeCode } from '@golden-crm/shared';
import { CallOutcomeError, resolveCommunication } from './telemarketingCallOutcome.js';

// ── D4: the channel is the source; the reports column is derived ─────────────

test('every channel maps to its reports method', () => {
  assert.deepEqual(resolveCommunication('cellular_call'), { channel: 'cellular_call', method: 'phone' });
  assert.deepEqual(resolveCommunication('cellular_text'), { channel: 'cellular_text', method: 'cellular_text' });
  assert.deepEqual(resolveCommunication('whatsapp_call'), { channel: 'whatsapp_call', method: 'whatsapp_voice' });
  assert.deepEqual(resolveCommunication('whatsapp_text'), { channel: 'whatsapp_text', method: 'whatsapp_text' });
});

test('a legacy body with the method only still resolves both columns', () => {
  assert.deepEqual(resolveCommunication(undefined, 'phone'), { channel: 'cellular_call', method: 'phone' });
  assert.deepEqual(resolveCommunication(null, 'whatsapp_voice'), { channel: 'whatsapp_call', method: 'whatsapp_voice' });
});

test('nothing sent is a cellular call', () => {
  assert.deepEqual(resolveCommunication(undefined, undefined), { channel: 'cellular_call', method: 'phone' });
});

test('a value outside the lists is rejected with 400', () => {
  for (const [channel, method] of [['telegram', undefined], [undefined, 'sms'], ['phone', undefined]] as const) {
    assert.throws(
      () => resolveCommunication(channel, method),
      (err: unknown) => err instanceof CallOutcomeError && err.status === 400,
    );
  }
});

// ── D2: which outcomes are follow-ups ───────────────────────────────────────

test('follow-up outcomes include the two legacy callback codes', () => {
  for (const code of ['currently_busy', 'customer_requested_followup', 'other_company_callback', 'seen_offer_callback']) {
    assert.equal(isFollowUpOutcomeCode(code), true, code);
  }
  for (const code of ['no_answer', 'not_interested', 'booked_marketing_appointment', 'message_sent']) {
    assert.equal(isFollowUpOutcomeCode(code), false, code);
  }
});

// ── D1 contract: the browser no longer writes what a call leaves behind ──────

const workspace = readFileSync(
  new URL('../../web/src/pages/TelemarketerWorkspace.tsx', import.meta.url),
  'utf8',
);
const saveOutcome = workspace.slice(
  workspace.indexOf('const handleSaveOutcome = async'),
  workspace.indexOf('// ── Appointment save handler'),
);

test('the workspace sends one call request and writes no call side effect itself', () => {
  assert.ok(saveOutcome.length > 0);
  assert.doesNotMatch(saveOutcome, /customerCalls\.create/);
  assert.doesNotMatch(saveOutcome, /openTasks\.update/);
  assert.doesNotMatch(saveOutcome, /contacts:\s*updatedContacts/);
  assert.doesNotMatch(saveOutcome, /\.catch\(\(\) => \{\}\)/);
  assert.match(saveOutcome, /followUp: extras\?\.followUp \?\? null/);
  assert.match(saveOutcome, /phoneStatusUpdate:/);
});

test('follow-up reasons come from the approved list on every recording path', () => {
  for (const rel of [
    '../../web/src/components/telemarketing/OutcomeRecorderModal.tsx',
    '../../web/src/components/customers/MessageReplyOutcomeModal.tsx',
  ]) {
    const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(source, /'customer_followup_reasons'/, rel);
    assert.doesNotMatch(source, /telemarketing_reschedule_reason/, rel);
    // Reasons are stored by id on the call, never folded into the notes text.
    assert.doesNotMatch(source, /`سبب: \$\{/, rel);
  }
});

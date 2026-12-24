import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getOutcomeSaveErrorMessage } from './outcomeSaveError.js';

test('save errors retain a useful message and have a localized fallback', () => {
    assert.equal(
        getOutcomeSaveErrorMessage(new Error('هذا الموعد محجوز مسبقاً للفريق في نفس الوقت.')),
        'هذا الموعد محجوز مسبقاً للفريق في نفس الوقت.',
    );
    assert.equal(
        getOutcomeSaveErrorMessage({ status: 500 }),
        'تعذّر التأكد من حفظ نتيجة التواصل. راجع حالة جهة الاتصال قبل إعادة المحاولة',
    );
});

test('the outcome modal catches rejected saves and renders an in-context alert', () => {
    const modal = readFileSync(
        new URL('./OutcomeRecorderModal.tsx', import.meta.url),
        'utf8',
    );

    assert.match(modal, /catch \(error\) \{\s*setSaveError\(getOutcomeSaveErrorMessage\(error\)\);/);
    assert.match(modal, /role="alert"/);
    assert.match(modal, /aria-live="assertive"/);
});

test('shared modal consumers reject failures instead of swallowing them', () => {
    const workspace = readFileSync(
        new URL('../../pages/TelemarketerWorkspace.tsx', import.meta.url),
        'utf8',
    );
    const clientProfile = readFileSync(
        new URL('../../pages/ClientProfile.tsx', import.meta.url),
        'utf8',
    );
    const bookingStart = workspace.indexOf("if (outcome === 'booked_marketing_appointment') {");
    const bookingEnd = workspace.indexOf('// The visit is committed.');
    const bookingFailurePath = workspace.slice(bookingStart, bookingEnd);

    assert.ok(bookingStart >= 0 && bookingEnd > bookingStart);
    // The failure is rethrown to the modal (a closed plan gets its own message).
    assert.match(bookingFailurePath, /catch \(err: any\) \{[^}]*?throw new Error\(actionErrorMessage\(/);
    // Clearing the banner before the request is fine; a failure must not land there.
    assert.doesNotMatch(bookingFailurePath, /setCallLogSaveError\((?!null\))/);
    assert.match(clientProfile, /catch \(err: any\) \{[\s\S]*?throw err instanceof Error/);
});

test('background data refreshes do not reset an open outcome session', () => {
    const modal = readFileSync(
        new URL('./OutcomeRecorderModal.tsx', import.meta.url),
        'utf8',
    );
    const effectStart = modal.indexOf('if (!isOpen) {');
    const resetStart = modal.indexOf("setMethod('cellular');", effectStart);

    assert.ok(effectStart >= 0, 'the open-session effect must exist');
    assert.match(
        modal.slice(effectStart, resetStart),
        /if \(!isOpen\) \{\s*openSessionInitializedRef\.current = false;\s*return;/,
    );
    assert.match(
        modal.slice(effectStart, resetStart),
        // The session starts once the customer's details are there (water-source default).
        /if \(!openSessionInitializedRef\.current && entityDetails\) \{\s*openSessionInitializedRef\.current = true;/,
    );
    assert.match(
        modal.slice(resetStart, modal.indexOf('}, [isOpen, task, preselectedContactId, appointmentDate, entityDetails]);', resetStart)),
        /setOutcome\(null\)/,
    );
});

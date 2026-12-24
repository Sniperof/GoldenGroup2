import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The modal imports the API client and React; read the helper's source instead
// of importing the component, and evaluate the pure function on its own.
const source = readFileSync(new URL('./NewServiceRequestModal.tsx', import.meta.url), 'utf8');
const start = source.indexOf('export function serviceRequestCreateError');
const end = source.indexOf('\nexport default function', start);
const body = source.slice(start, end)
  .replace('export function serviceRequestCreateError(e: any): string', 'return function (e)');
const serviceRequestCreateError = new Function(body)() as (e: any) => string;

function refused(details: Record<string, unknown>) {
  return { message: 'service_request_subject_forbidden', payload: { error: 'service_request_subject_forbidden', details } };
}

test('a request whose branch could not be resolved explains it in Arabic', () => {
  assert.match(serviceRequestCreateError(refused({ reason: 'branch_unresolved', branchResolutionStatus: 'ambiguous' })), /تعذر تحديد فرع الطلب/);
  assert.match(serviceRequestCreateError(refused({ reason: 'branch_unresolved', branchResolutionStatus: 'no_coverage' })), /لا يوجد فرع يغطي/);
});

test('a branch outside the employee scope is explained, and other errors keep their text', () => {
  assert.match(serviceRequestCreateError(refused({ reason: 'branch_out_of_scope' })), /ليس ضمن صلاحيتك/);
  assert.equal(serviceRequestCreateError(new Error('نص آخر')), 'نص آخر');
});

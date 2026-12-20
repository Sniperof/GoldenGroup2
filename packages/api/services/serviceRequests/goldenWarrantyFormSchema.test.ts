import assert from 'node:assert/strict';
import test from 'node:test';
import { GOLDEN_WARRANTY_FORM_VERSION, validateGoldenWarrantyForm } from './goldenWarrantyFormSchema.js';

test('golden warranty accepts one installed device and a model-derived period', () => {
  assert.deepEqual(validateGoldenWarrantyForm({
    requestType: 'golden_warranty',
    formVersion: GOLDEN_WARRANTY_FORM_VERSION,
    submissionMode: 'for_self',
    installedDeviceId: 41,
    requestedWarrantyMonths: 24,
    beneficiaryContactConsentConfirmed: true,
  }), { ok: true, issues: [], unknownFields: [] });
});

test('golden warranty accepts another beneficiary and a catalog model without a referrer', () => {
  const result = validateGoldenWarrantyForm({
    requestType: 'golden_warranty',
    formVersion: GOLDEN_WARRANTY_FORM_VERSION,
    submissionMode: 'for_another',
    firstName: 'Beneficiary',
    lastName: 'Person',
    phoneNumber: '0930000000',
    primaryPhoneHasWhatsapp: false,
    requesterFirstName: 'Requester',
    requesterLastName: 'Person',
    requesterPhone: '0940000000',
    requesterPhoneHasWhatsapp: true,
    deviceModelId: 12,
    serialNumber: 'OPTIONAL',
    governorate: 1,
    cityOrArea: 2,
    subArea: 3,
    detailedAddress: 'Building 12',
    requestedWarrantyMonths: 12,
    beneficiaryContactConsentConfirmed: true,
  });
  assert.equal(result.ok, true);
});

test('golden warranty accepts the shared address vocabulary and legacy geo aliases', () => {
  for (const address of [
    { governorate: 1, cityOrArea: 2, subArea: 3, neighborhood: 4, detailedAddress: 'Building 12' },
    { governorateId: 1, regionId: 2, subdistrictId: 3, neighborhoodId: 4, detailed_address: 'Building 12' },
  ]) {
    const result = validateGoldenWarrantyForm(address);
    assert.deepEqual(result, { ok: true, issues: [], unknownFields: [] });
  }
});

test('golden warranty rejects price, multiple devices, and referrer semantics', () => {
  const result = validateGoldenWarrantyForm({
    price: 100,
    deviceModelIds: [1, 2],
    referrerMode: 'requester',
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.unknownFields.sort(), ['deviceModelIds', 'price', 'referrerMode']);
});

// QA 2026-12-20: notes are optional; a request without them was refused with
// missing_problem_description because the notes were its only description.
test('a golden-warranty request always has a description, with or without notes', async () => {
  const { goldenWarrantyProblemDescription } = await import('./goldenWarrantyFormSchema.js');
  assert.equal(goldenWarrantyProblemDescription(undefined), 'طلب ضمان ذهبي');
  assert.equal(goldenWarrantyProblemDescription('   '), 'طلب ضمان ذهبي');
  assert.equal(goldenWarrantyProblemDescription(' بعد الساعة 5 '), 'طلب ضمان ذهبي - بعد الساعة 5');
  const { readFileSync } = await import('node:fs');
  for (const file of ['./mobileGoldenWarrantyIntake.ts', './internalGoldenWarrantyRequest.ts']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /problemDescription: goldenWarrantyProblemDescription\(/, file);
  }
});

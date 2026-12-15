import assert from 'node:assert/strict';
import test from 'node:test';

// Dynamic import: reviewOtp.ts parses the env at load time, so set it first.
process.env.APP_REVIEW_OTP_PHONES = '0999000111, +963 999 000 222';
process.env.APP_REVIEW_OTP_CODE = '123456';
process.env.OTP_CODE_LENGTH = '6';
const { parseReviewOtpConfig, reviewOtpCodeFor } = await import('./reviewOtp.js');

test('off when both variables are empty', () => {
  assert.equal(parseReviewOtpConfig('', '', 6), null);
  assert.equal(parseReviewOtpConfig(undefined, undefined, 6), null);
});

test('half-configured refuses to boot', () => {
  assert.throws(() => parseReviewOtpConfig('0999000111', '', 6), /set together/);
  assert.throws(() => parseReviewOtpConfig('', '123456', 6), /set together/);
});

test('code must match OTP_CODE_LENGTH digits', () => {
  assert.throws(() => parseReviewOtpConfig('0999000111', '1234', 6), /exactly 6 digits/);
  assert.throws(() => parseReviewOtpConfig('0999000111', '12345a', 6), /exactly 6 digits/);
});

test('an invalid number refuses to boot', () => {
  assert.throws(() => parseReviewOtpConfig('0999000111,12345', '123456', 6), /invalid mobile/);
});

test('numbers are normalized like app_accounts.primary_mobile', () => {
  const config = parseReviewOtpConfig('+963999000111 , 00963999000222', '654321', 6);
  assert.deepEqual([...config!.phones], ['0999000111', '0999000222']);
  assert.equal(config!.code, '654321');
});

test('only listed numbers get the fixed code', () => {
  assert.equal(reviewOtpCodeFor('0999000111'), '123456');
  assert.equal(reviewOtpCodeFor('0999000222'), '123456');
  assert.equal(reviewOtpCodeFor('0999000333'), null);
});

// ============================================================
// services/otp/reviewOtp.ts
// ============================================================
// Store-review numbers: a fixed OTP for the Google Play / App Store review
// teams, who cannot receive an SMS on a Syrian number.
//
// For a number listed in APP_REVIEW_OTP_PHONES, sendOtp stores the hash of the
// fixed APP_REVIEW_OTP_CODE instead of a random code and sends no SMS. Every
// other rule is unchanged: purpose preconditions (login still needs an active
// account on that number), TTL, resend window, attempt limit, one-time handle.
// The only rule it skips is the per-number daily cap, which exists to bound SMS
// spend — no SMS is sent here, and a review team may sign in many times a day.
//
// Off by default: both variables empty → feature disabled. Half-configured or
// malformed → the server refuses to boot (fail-closed, like OTP_PROVIDER).
// The listed numbers must belong to a demo client record, never to a real
// customer: anyone holding the number + code can sign in to that account.
// ============================================================

import { normalizePhone, isValidSyrianMobile } from '../../utils/contactValidation.js';
import { APP_REVIEW_OTP_PHONES, APP_REVIEW_OTP_CODE, OTP_CODE_LENGTH } from '../../config/env.js';

export interface ReviewOtpConfig {
  phones: ReadonlySet<string>;
  code: string;
}

/** Pure parser — exported for tests. Returns null when the feature is off. */
export function parseReviewOtpConfig(
  rawPhones: string | undefined,
  rawCode: string | undefined,
  codeLength: number,
): ReviewOtpConfig | null {
  const phoneList = (rawPhones ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const code = (rawCode ?? '').trim();

  if (phoneList.length === 0 && !code) return null;
  if (phoneList.length === 0 || !code) {
    throw new Error(
      'APP_REVIEW_OTP_PHONES and APP_REVIEW_OTP_CODE must be set together (or both left empty).',
    );
  }
  if (!new RegExp(`^\\d{${codeLength}}$`).test(code)) {
    throw new Error(`APP_REVIEW_OTP_CODE must be exactly ${codeLength} digits (OTP_CODE_LENGTH).`);
  }

  const phones = new Set<string>();
  for (const raw of phoneList) {
    const normalized = normalizePhone(raw);
    if (!isValidSyrianMobile(normalized)) {
      throw new Error(`APP_REVIEW_OTP_PHONES contains an invalid mobile number: "${raw}".`);
    }
    phones.add(normalized);
  }
  return { phones, code };
}

const config = parseReviewOtpConfig(APP_REVIEW_OTP_PHONES, APP_REVIEW_OTP_CODE, OTP_CODE_LENGTH);
if (config) {
  console.warn(`[boot] Store-review OTP enabled for ${config.phones.size} number(s) — no SMS is sent to them.`);
}

/** The fixed code for a store-review number, or null for every other number. */
export function reviewOtpCodeFor(normalizedPhone: string): string | null {
  return config && config.phones.has(normalizedPhone) ? config.code : null;
}

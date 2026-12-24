const NO_TEAM_NAME = 'اسم الفريق غير متاح';

export function teamDisplayName(label?: string | null): string {
  const name = label?.trim();
  if (!name || /^(?:(?:team|solo)_\d+|فريق(?: طوارئ)?(?: #\d+)?)$/.test(name)) {
    return NO_TEAM_NAME;
  }
  return name;
}

export { contactTargetStatusLabel } from '@golden-crm/shared';

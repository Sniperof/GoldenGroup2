// The pre/post forms currently expose the same twenty manual inputs.
// Only a trusted form definition can narrow this list. Never take it from a request.
export const maintenanceReadingKeys: readonly string[] = Object.freeze(['waterSourceType','waterSourceTds','waterPressure','hasPressureRegulator',
'tapTdsBefore','pumpPressure','membraneOutputTds','membraneInputTds','membraneFlow','flowCupSize',
'sterilizationTransformer','uvLamp','sterilizationSleeve','highPressureTds','lowPressureSwitch',
'tankTds','valveType','pumpTransformer','hasFifthTap','deviceConnection']);

export function maintenanceNotesRequired(
  values: Record<string, unknown>,
  visible: readonly string[] = maintenanceReadingKeys,
): boolean {
  return maintenanceReadingKeys.some(key => {
    if (!visible.includes(key)) return false;
    const value = values[key];
    return value == null || (typeof value === 'string' && !value.trim());
  });
}

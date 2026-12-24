import { writeErrorMessage } from '../../lib/uiErrors';

export function getOutcomeSaveErrorMessage(error: unknown): string {
    return writeErrorMessage(error, 'تعذّر حفظ نتيجة التواصل.', 'تعذّر التأكد من حفظ نتيجة التواصل. راجع حالة جهة الاتصال قبل إعادة المحاولة');
}

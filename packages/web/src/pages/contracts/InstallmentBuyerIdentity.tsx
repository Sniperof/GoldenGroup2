// البيانات القانونية التسع التي يشترطها البيع بالتقسيط. مصدر كل حقل مرتّب:
// ما ثُبِّت على العقد أولاً، ثم سجل الزبون. `contract` يعني حقل buyer_* على
// العقد، و`client` يعني عمود على clients.
export const SETTLE_LEGAL_FIELDS = [
  { key: 'fatherName', label: 'اسم الأب', type: 'text', from: 'client', clientKey: 'fatherName' },
  { key: 'nationalId', label: 'الرقم الوطني', type: 'text', from: 'client', clientKey: 'nationalId' },
  { key: 'buyerMotherName', label: 'اسم الأم', type: 'text', from: 'both', contractKey: 'buyerMotherName', clientKey: 'motherName' },
  { key: 'buyerGender', label: 'الجنس', type: 'gender', from: 'both', contractKey: 'buyerGender', clientKey: 'gender' },
  { key: 'buyerBirthDate', label: 'تاريخ الميلاد', type: 'date', from: 'both', contractKey: 'buyerBirthDate', clientKey: 'birthDate' },
  { key: 'buyerNationalIdRegistry', label: 'القيد', type: 'text', from: 'both', contractKey: 'buyerNationalIdRegistry', clientKey: 'nationalIdRegistry' },
  { key: 'buyerNationalIdIssuedBy', label: 'أمانة السجل', type: 'text', from: 'both', contractKey: 'buyerNationalIdIssuedBy', clientKey: 'nationalIdIssuedBy' },
  { key: 'buyerNationalIdIssueDate', label: 'تاريخ منح الهوية', type: 'date', from: 'both', contractKey: 'buyerNationalIdIssueDate', clientKey: 'nationalIdIssueDate' },
  { key: 'buyerNationalIdBox', label: 'الخانة', type: 'text', from: 'both', contractKey: 'buyerNationalIdBox', clientKey: 'nationalIdBox' },
] as const;

/** التاريخ يصل أحياناً بصيغة ISO كاملة؛ حقول التاريخ تحتاج YYYY-MM-DD. */
function toDateInputValue(raw: unknown): string {
  if (!raw) return '';
  const s = String(raw);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
}

/** تعبئة أوّلية من العقد ثم الزبون، حتى يرى المستخدم المسجَّل فعلاً لا تخميناً. */
export function seedSettleLegal(contract: any): Record<string, string> {
  const client = contract?.client ?? {};
  const seeded: Record<string, string> = {};
  for (const field of SETTLE_LEGAL_FIELDS) {
    const fromContract = 'contractKey' in field ? contract?.[field.contractKey] : null;
    const fromClient = 'clientKey' in field ? client?.[field.clientKey] : null;
    const raw = fromContract ?? fromClient ?? '';
    seeded[field.key] = field.type === 'date' ? toDateInputValue(raw) : (raw ? String(raw) : '');
  }
  return seeded;
}

export default function InstallmentBuyerIdentity({ contract }: { contract: {
  paymentType?: string | null;
  client?: Record<string, unknown> | null;
  [key: string]: unknown;
} }) {
  if (contract.paymentType !== 'installment') return null;
  const values = seedSettleLegal(contract);
  return (
    <section aria-label="الهوية القانونية للمشتري" className="@container mt-4 rounded-2xl border border-slate-200 bg-slate-50 p-4">
      <h3 className="mb-3 text-sm font-bold text-slate-800">الهوية القانونية للمشتري</h3>
      <dl className="flex flex-wrap gap-3">
        {SETTLE_LEGAL_FIELDS.map(field => {
          const value = values[field.key]?.trim();
          const display = field.type !== 'gender' ? value
            : value === 'male' ? 'ذكر' : value === 'female' ? 'أنثى' : null;
          const numeric = field.type === 'date' || field.key === 'nationalId';
          return (
            <div key={field.key} className="min-w-0 grow basis-full @xs:basis-[45%] @lg:basis-[30%] @3xl:basis-[17%]">
              <dt className="mb-1 text-xs text-slate-500">{field.label}</dt>
              <dd className="break-words text-sm font-semibold text-slate-800">
                {display ? <bdi dir={numeric ? 'ltr' : 'auto'}>{display}</bdi>
                  : <span className="font-normal text-slate-400">غير مسجّل</span>}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

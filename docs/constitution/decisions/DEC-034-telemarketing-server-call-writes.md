# قرار معماري: كتابة ما بعد المكالمة على الخادم، والمتابعة لمهام مختارة، وتنظيف بقايا التيلماركتر

> **رقم القرار:** DEC-034
> **التاريخ:** 2026-12-13
> **الحالة:** 🟡 معتمد — غير منفَّذ
> **الكيانات:** `telemarketing_call_logs`، `customer_call_logs`، `call_task_links`، `open_tasks`، `clients.contacts`، `contact_targets`، `telemarketing_task_list_items`، `permissions`، `telemarketing_appointments`
> **يعتمد على:** [DEC-003](DEC-003-visit-task-unification.md)، [DEC-004](DEC-004-visit-task-lifecycle-refinement.md) D22، [DEC-005](DEC-005-contact-targets-filter.md)، [DEC-006](DEC-006-pending-resolutions-round1.md) D39، [DEC-033](DEC-033-not-interested-task-refusal.md)
> **يكمل:** DEC-033 §3 (ازدواج كتابة المكالمة، كان خارج نطاقه)

## 1. الخلفية

بعد DEC-033 صار «غير مهتم» يُسجَّل على الخادم في معاملة واحدة. أما بقية النتائج فما زالت تُكتب من المتصفح في عدة طلبات (الكود في 2026-12-13، `TelemarketerWorkspace.tsx`):

| الموضع | ما يحدث |
|---|---|
| سجل المكالمة | طلب أول يكتب `telemarketing_call_logs` عبر `POST /telemarketing/call-logs`، ثم طلب ثانٍ يكتب `customer_call_logs` عبر `POST /customers/:id/calls`. فشل الثاني يُبتلع (`.catch(() => {})`)، فتظهر المكالمة في التقارير ولا تظهر في سجل اتصال الزبون |
| نتائج المتابعة | «مشغول حالياً» و«طلب متابعة» (ومعهما الرمزان القديمان `other_company_callback` و`seen_offer_callback`) تحوّل **كل** مهام الجهة إلى `needs_follow_up` بطلب `PUT /open-tasks/:id` لكل مهمة، والأخطاء تُبتلع. ومن لا يملك تعديل المهام لا تتغير مهامه ولا يرى خطأ |
| حالة الرقم | نتائج «لم يُرد» تعيد كتابة مصفوفة `clients.contacts` كاملة من المتصفح، والخطأ يُبتلع |
| الحجز من الموعد المتوقع | `POST /open-tasks/:id/schedule-from-expected` يحجز الزيارة في معاملة `bookVisit`، ثم يغلق الجهة ويحدّث بنود الكشف بعدها خارجها. أما `POST /telemarketing/book-visit` فيفعل ذلك داخل المعاملة منذ `383885b` |
| وسيلة الاتصال | `communication_method` نص حر بلا تحقق (ثغرة §9.3 في دستور التيلماركتر) |
| الصلاحيات | أربعة مفاتيح معرّفة لا يفحصها أي مسار: `telemarketing.appointments.create`، `telemarketing.appointments.view`، `telemarketing.calls.view_history`، `telemarketing.targets.view` |
| بقايا الحجز القديم | جدول `telemarketing_appointments` لا يقرأه ولا يكتبه أي كود، و`POST /telemarketing/appointments` يرد `410` منذ 2026-06-10 ولا تستدعيه الواجهة |

## 2. القرارات الملزمة (صاحب المنتج، 2026-12-13)

### D1 — كل كتابة ما بعد المكالمة على الخادم، في معاملة واحدة
`POST /telemarketing/call-logs` يصبح الطلب الوحيد الذي ترسله الواجهة بعد المكالمة، ويكتب في معاملة واحدة:

| الجزء | ما يُكتب |
|---|---|
| المكالمة | `telemarketing_call_logs` (مصدر تقارير التيلماركتر) و`customer_call_logs` (سجل اتصال الزبون، DEC-P) معاً، مع `call_task_links` لمهام الجهة |
| حالة الرقم | الرقم المختار وحده داخل `clients.contacts` يُحدَّث بالحالة الجديدة، لا المصفوفة كلها |
| المتابعة | وفق D2 |
| جهة الاتصال | كما اليوم (`latest_call_outcome`، الحالة) |

إما تنجح الأجزاء كلها أو لا يُحفظ شيء، والخطأ يصل للتيلماركتر. ولا يكتب المتصفح بعد ذلك في `customer_call_logs` ولا في `open_tasks` ولا في `clients.contacts` بسبب مكالمة.

الحقول التي كانت ترسلها الواجهة للطلب الثاني (`contactId`، `answeredBy`، `communicationChannel`، `status`، `callDate`) تنتقل إلى جسم `/call-logs`. مسار `POST /customers/:id/calls` يبقى للمكالمات المسجلة من خارج مساحة التيلماركتر.

### D2 — المتابعة على مهام يختارها التيلماركتر
عند اختيار نتيجة متابعة تعرض النافذة مهام الجهة المفتوحة، كلها محددة افتراضياً، كما في نافذة الرفض (DEC-033 D1). ولا تُقبل متابعة بلا مهمة واحدة على الأقل.

- المهام المحددة تصبح `needs_follow_up`، وتحمل تاريخ المتابعة والأولوية وسبب الانتظار المختار.
- المهام غير المحددة لا تتغير.
- الجهة تبقى `contacted`. لا إغلاق تلقائي في المتابعة، ولو حُددت كل المهام.
- كل أنواع المهام (`marketing`، `service`، `collection`) تقبل المتابعة.
- يتحقق الخادم أن كل مهمة محددة مفتوحة ضمن الجهة نفسها، وإلا يرد `409`.
- روابط المهام المحددة في `call_task_links` تُوسم `is_primary`، فهي موضوع المكالمة (DEC-R).

### D3 — الحجز من الموعد المتوقع في معاملة واحدة
في `schedule-from-expected` يدخل إغلاق الجهة (`closing_reason = 'booked'`) وتحديث بنود الكشف إلى `booked` ومزامنة البنود الشقيقة في معاملة `bookVisit` نفسها، كما في `book-visit`. إما يُحجز كل شيء أو لا يُحفظ شيء.

### D4 — وسيلة الاتصال من قائمة ثابتة
يتحقق الخادم من وسيلة الاتصال، وأي قيمة خارج القائمة تُرفض بـ `400`. في الكود اليوم مفرداتان لعمودين:

| العمود | القيم المقبولة |
|---|---|
| `telemarketing_call_logs.communication_method` | `phone`، `cellular_text`، `whatsapp_text`، `whatsapp_voice` |
| `customer_call_logs.communication_channel` | `cellular_call`، `cellular_text`، `whatsapp_call`، `whatsapp_text` |

يستقبل الخادم القناة (`communicationChannel`) ويشتق منها `communication_method` بالمطابقة التي تجريها الواجهة اليوم: `cellular_call` ← `phone`، و`whatsapp_call` ← `whatsapp_voice`، والباقي بالاسم نفسه. ويُصحَّح مسار الرفض (DEC-033) الذي يكتب قيمة `communication_method` في عمود `communication_channel`.

### D5 — حذف مفاتيح الصلاحيات غير المستعملة
تُحذف بهجرة، مع منحها للأدوار في `role_permissions` و`role_permission_grants`:

| المفتاح | السبب |
|---|---|
| `telemarketing.appointments.create` | للحجز القديم الملغى، والحجز اليوم بـ `telemarketing.appointments.book` |
| `telemarketing.appointments.view` | للحجز القديم الملغى |
| `telemarketing.calls.view_history` | سجل اتصال الزبون محكوم بصلاحية الزبون نفسه |
| `telemarketing.targets.view` | كان مقرراً فرضه على مسار أهداف الاتصال (GAP-022)، لكن المسار `/api/contact-targets` حُذف كله في `383885b` (2026-11-22)، فلم يبقَ ما يُفرض عليه. واستعماله الوحيد كان شرطاً لمرة واحدة في الهجرة 271 |

### D6 — أرشفة `telemarketing_appointments`
تُعاد تسمية الجدول إلى `_archived_telemarketing_appointments` بهجرة، فإن ظهر اعتماد عليه أُعيد اسمه. حذفه نهائياً قرار لاحق مستقل.

### D7 — حذف مسار الحجز القديم
يُحذف `POST /telemarketing/appointments` (يرد `410` منذ 2026-06-10). لا تستدعيه الواجهة: `addAppointment` يستدعي `book-visit`، و`addDirectAppointment` يستدعي `schedule-from-expected`.

### D8 — الحجز يسجّل مكالمته بنفسه
نتيجة «حجز موعد» (`booked_marketing_appointment`) تُرسل بطلب واحد إلى `POST /telemarketing/book-visit`، يحمل بيانات المكالمة مع بيانات الحجز، ويكتب في معاملة واحدة:

| الجزء | ما يُكتب |
|---|---|
| المكالمة | `telemarketing_call_logs` و`customer_call_logs`، والزيارة تُربط بها في `field_visits.booking_call_log_id` |
| روابط المهام | `call_task_links` لمهام الجهة، والمهام المحجوزة تُوسم `is_primary` |
| الحجز | الزيارة ومهامها، وإغلاق الجهة بسبب `booked`، وبنود الكشف `booked` (كما اليوم) |
| بيانات الزبون | مصدر المياه (`waterSource`) إن أُدخل، بدل تحديثه من المتصفح بعد الحجز |

`POST /telemarketing/call-logs` يرفض نتيجة الحجز بـ `409 USE_BOOKING_ROUTE`، كما يرفض «غير مهتم» بـ `USE_REFUSAL_ROUTE`. فإن فشل الحجز (الموعد محجوز، الخطة مغلقة) لا تبقى مكالمة «حجز» بلا زيارة، وإعادة المحاولة بوقت آخر لا تكتب مكالمة ثانية.

الحجز من الموعد المتوقع (`schedule-from-expected`، نافذة «حجز مباشر») لا يسجّل مكالمة، ويبقى كذلك. يدخل مصدر المياه في معاملته أيضاً، مع D3.

`callLogId` في جسم `book-visit` يبقى مقبولاً لتوافق الطلبات القديمة، ولا تستعمله الواجهة بعد ذلك.

## 3. خارج النطاق

| البند | الحالة |
|---|---|
| توحيد مفردتي وسيلة الاتصال في عمود واحد | D4 يثبّت القائمتين ويشتق إحداهما من الأخرى، والتوحيد قرار لاحق |
| حذف `telemarketing_appointments` نهائياً | بعد فترة من الأرشفة (D6) |
| التحقق من `outcome` على الخادم | قيد `CHECK` في القاعدة (الهجرة 048) يكفي حالياً |

## 4. الأثر على الدستور

| الموضع | التعديل |
|---|---|
| `domains/telemarketing.md` §2.4 | الجدول مؤرشف (D6) |
| `domains/telemarketing.md` §6 و§9.1 | GAP-022 مغلقة بحذف المسار في `383885b` |
| `domains/telemarketing.md` §9.3 | تُحل بـ D4 |
| `domains/telemarketing.md` §6 و§7 | حذف مسار `/appointments`، وجسم `/call-logs` الجديد (عند التنفيذ) |
| `decisions/DEC-033` §3 | ازدواج الكتابة يعالجه هذا القرار |
| `INDEX.md` | سطر القرار |

## 5. ملاحظات التنفيذ

| الجزء | ما يتغير |
|---|---|
| الهجرة | حذف المفاتيح الأربعة ومنحها (D5)، وإعادة تسمية `telemarketing_appointments` (D6) |
| الخادم | `/call-logs`: معاملة تكتب الجدولين والروابط وحالة الرقم والمتابعة (D1، D2)، والتحقق من القناة (D4)، ورفض نتيجة الحجز (D8)؛ `book-visit`: تسجيل المكالمة ومصدر المياه في معاملة الحجز (D8)؛ `schedule-from-expected`: تمرير إغلاق الجهة وتحديث البنود إلى معاملة `bookVisit` (D3)؛ تصحيح القناة في `services/telemarketingRefusal.ts` (D4)؛ حذف مسار `/appointments` (D7) |
| الواجهة | `OutcomeRecorderModal`: قائمة المهام في نتائج المتابعة (D2)؛ `TelemarketerWorkspace.tsx`: حذف استدعاء `customerCalls.create` وتحديث المهام والأرقام من المتصفح، وإرسال الحقول كلها إلى `/call-logs` (D1)؛ نتيجة الحجز طلب واحد إلى `book-visit` بلا `addCallLog` قبله ولا تحديث مصدر المياه بعده (D8) |
| الاختبارات | وحدة لـ D2 وD4، وتكامل لمعاملة `/call-logs` و`book-visit` (ترجع القاعدة كما في اختبار DEC-033)، وعقد يمنع عودة الكتابة من المتصفح |

## 6. إضافات أثناء التنفيذ

| الإضافة | ما تقرر |
|---|---|
| سبب المتابعة على المكالمة (الهجرة 531) | نتيجتا «مشغول حالياً» و«طلب متابعة» تُلزمان بسبب من `customer_followup_reasons`، يُحفظ على المكالمة في `customer_call_logs.followup_reason_id` و`followup_reason_label`، كسبب الرفض ([DEC-033](DEC-033-not-interested-task-refusal.md)). مسار التيلماركتر ينسخه أيضاً سبب انتظار للمهام المختارة (D2)، والتسجيل من ملف الزبون يحفظه على المكالمة وحدها |

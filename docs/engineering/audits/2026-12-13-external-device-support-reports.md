# تشخيص بلاغات دعم الزبون — الأجهزة الخارجية (تشرين الثاني وكانون الأول 2026)

> **التاريخ:** 2026-12-13
> **الكود المفحوص:** `origin/dev` = `2e4954b`، وحده.
> **الطريقة:** قراءة الكود فقط. لا قاعدة بيانات في بيئة الفحص، ولم يُشغَّل التطبيق. ما يحتاج القاعدة مذكور مع استعلام قراءة.
> **الحالة:** تشخيص فقط. لم يُعدَّل أي كود ولم يُكتب قرار.
> **مرتبط:** [تشخيص بلاغات التيلماركتر](2026-12-13-telemarketing-support-reports.md)، وكان بند الطارئة الخارجية فيه قبل نقله إلى هنا.

«جهاز خارجي» = جهاز لم تبعه الشركة: `service_requests.device_source = 'external_device'` و`installed_devices.device_source = 'external'`.

مرتبة من الأخطر إلى الأبسط:

| # | البلاغ | موجودة؟ | الأثر |
|---|---|---|---|
| 1 | طارئة لجهاز خارجي لا تترقّى لمهمة (22/11، 09/12، والجزء الثاني من بلاغ التطبيق 09/12) | نعم، مؤكد | لا يمكن ترقية أي طارئة لجهاز خارجي، من أي قناة |
| 2 | «حل في الاستلام» لطارئة يعطي خطأ ولا يحفظ (22/11) | نعم، مؤكد | للجهاز الخارجي مستحيل دائماً، ولجهاز الشركة يتطلب شروطاً لا يذكرها الدستور |
| 3 | طلب صيانة دورية من التطبيق «لم يُستلم» (09/12) | مرجّح، يحتاج القاعدة | الطلب قد يكون محفوظاً لكنه غير ظاهر لموظفي المركز |
| 4 | عنوان تركيب الجهاز الخارجي يفرض الحي ولا يقبل الناحية (17/11) | نعم، مؤكد | لا يمكن تسجيل جهاز خارجي في ناحية بلا أحياء |
| 5 | «الجهاز خارج الخدمة» في التطبيق (09/12) | وصف حالة، لا خلل | يحتاج القاعدة لمعرفة سبب الحالة |
| 6 | «التعامل مع جهاز خارجي» (19/11) | لا يمكن الحكم | يحتاج الصورة المرفقة بالبلاغ |

---

## 1. طارئة لجهاز خارجي لا تترقّى لمهمة

**البلاغات:**
- 22/11: «عند تفعيل الطلب يطلب النظام ربط الجهاز وإضافة عطل، عند تفعيل الجهاز من سجل الزبون والعودة للربط بالطلب ليتحول إلى مهمة لا يمكن الربط».
- 09/12 (Saleh): «تم تفعيل جهاز خارجي من سجل الزبون وتم تحديد عطل محدد، لم يتم الحفظ وترقية الطلب إلى مهمة».
- 09/12 (حساب تطبيق): «لم نتمكن من ترقية مهمة طارئة».

**موجودة؟** نعم، مؤكدة من الكود، ولم تُصلَح منذ أول بلاغ.

### 1.1 السبب الرئيسي: حلقة مغلقة

| الخطوة | الشرط | الموضع |
|---|---|---|
| إضافة عطل | تحتاج `installed_device_id` على الطلب | الواجهة: `packages/web/src/components/service-requests/ProblemsList.tsx:96-97` («يَلزم ربط جهاز قبل إضافة عطل»)؛ الخادم: `assertDeviceOwnership` في `problemsService.ts:153-167`؛ القاعدة: `service_request_problems.installed_device_id NOT NULL` (`migrations/242_service_request_problems.sql:42`) |
| ربط جهاز بالطلب | منتقي «ربط جهاز المستفيد» مخفي للأجهزة الخارجية | `ServiceRequestDetailPage.tsx:1351` (`req.deviceSource !== 'external_device' && ...`) |
| «تفعيل» الجهاز الخارجي | اختيار الموديل يبقى حالة محلية في الصفحة (`externalModelChoice`) ولا يُحفظ، ويُرسل مع الترقية فقط | `ServiceRequestDetailPage.tsx:1377-1393` |
| إنشاء الجهاز الخارجي | يتم **داخل** الترقية فقط (`createLightweightInstalledDevice` ثم `UPDATE service_requests SET installed_device_id`) | `packages/api/services/serviceRequests/promoteService.ts:143-171` |
| الترقية | تشترط عطلاً واحداً على الأقل؛ والفحص يأتي بعد إنشاء الجهاز في المعاملة نفسها، فيُلغى كل شيء | `promoteService.ts:207-221` (`structured_problem_required`)؛ والزر معطّل في الواجهة: `ServiceRequestDetailPage.tsx:297-298` و`1104` |

فالعطل يحتاج جهازاً، والجهاز لا يُنشأ إلا في الترقية، والترقية تحتاج عطلاً.

**التاريخ:** آخر تعديل على هذه المسارات هو `228e1f4` (2026-11-22، سجل نشاط الأجهزة). أضاف `labelDeviceChange` فقط، ولم يمس قواعد العطل والترقية. فالخلل لم يُصلَح قط.

### 1.2 لماذا لا ينفع تفعيل الجهاز من سجل الزبون (بلاغ 22/11)
- منتقي «ربط جهاز المستفيد» مخفي في صفحة الطلب حين يكون الطلب لجهاز خارجي (`ServiceRequestDetailPage.tsx:1351`، `req.deviceSource !== 'external_device' && ...`). فالجهاز المُسجَّل من تبويب أجهزة الزبون لا يمكن اختياره.
- حتى لو رُبط، الترقية تتجاهل الجهاز المربوط وتنشئ جهازاً جديداً دائماً لكل طلب `external_device` (`promoteService.ts:143`). مع الرقم التسلسلي نفسه تفشل بـ `device_serial_conflict`، وبدونه يتكرر الجهاز.

### 1.3 طلبات التطبيق: سببان إضافيان
- **اسم الجهاز لا يُحفظ.** `mobileEmergencyMaintenanceIntake.ts:418-440` لا يمرر `externalDeviceName` ولا `externalDeviceSerial` إلى `createServiceRequest`. الاسم يذهب إلى لقطة الجهاز فقط. فترد الترقية بـ `external_device_name_required` (`promoteService.ts:618-619`).
- **جهاز خارجي مسجّل مسبقاً.** إن اختار الزبون في التطبيق جهازاً مسجّلاً مصدره `external`، يُحفظ الطلب `external_device` **مع** `installed_device_id` (`mobileEmergencyMaintenanceIntake.ts:211`). والترقية تتجاهل الرقم وتحاول إنشاء جهاز جديد، فتفشل بشرط الموديل (`external_device_model_link_required`، السطر 145) أو باسم فارغ. والقيد الذي يمنع هذا الجمع موثّق في الدستور (`features/tasks/maintenance.md:1454`) ولم يُنفَّذ في الهجرات.

### 1.4 شروط أخرى في الترقية
لا يوجد شرط على حالة الجهاز أو العقد. الشروط بالترتيب، من `routes/serviceRequests.ts:1780-1822` ثم `promoteService.ts`:
- صلاحية القرار
- `target_branch_required`
- `open_tasks_branch_forbidden`
- `external_device_create_forbidden`، أي صلاحية `installed_devices.create_external`
- `invalid_status_for_promote`، والحالة المطلوبة `in_review`
- `beneficiary_client_required`
- `external_device_model_link_required`
- `external_device_name_required`
- `installed_device_beneficiary_mismatch`
- `structured_problem_required`
- `device_location_decision_required`
- `active_device_transfer_blocks_handoff`
- `client_branch_required`
- `merge_or_split_required`

**ما يحتاج القاعدة:**
```sql
SELECT sr.id, sr.channel, sr.status, sr.installed_device_id,
       sr.external_device_name IS NULL AS name_missing, sr.reported_device_model_id,
       (SELECT count(*) FROM service_request_problems p
         WHERE p.service_request_id = sr.id AND p.deleted_at IS NULL) AS problems
FROM service_requests sr
WHERE sr.request_type IN ('emergency_maintenance', 'periodic_maintenance')
  AND sr.device_source = 'external_device'
ORDER BY sr.created_at DESC LIMIT 50;
```

**الدستور:** `features/tasks/maintenance.md` §٠.١٣ وP-MAINT-SR-12 وSR-R004 وSR-AUTH-02 تقول إن طلب الجهاز الخارجي قابل للترقية وإن الجهاز يُنشأ فيها. و§٠.١٩ مع EM-PROB-05 تشترط جهازاً لكل عطل، فتتولّد الحلقة. أما `maintenance-v1.md:46,124,183` فما زال يقول إن الأجهزة الخارجية مؤجلة في V1.0.

---

## 2. «حل في الاستلام» لطارئة يعطي خطأ ولا يحفظ

**البلاغ:** 22/11: «عند تجربة حالة طلب طارئة - حل في الاستلام - تعطي رسالة خطأ ولا يتم الحفظ».

**موجودة؟** نعم، مؤكدة من الكود. الأسطر المعنية لم تتغير منذ الكومت الأول `25e7e6f`.

**المسار:** `TerminalTransitionModal.tsx` يرسل `POST /:id/resolve-at-intake` (`routes/serviceRequests.ts:1626`)، فيستدعي `transitionStatus` في `services/serviceRequests/stateMachine.ts`. الشروط:

| الرمز | السطر |
|---|---|
| `resolved_at_intake_requires_claim` | 262-272 |
| `resolved_at_intake_requires_beneficiary_client` | 283-290 |
| **`resolved_at_intake_requires_installed_device`** (للطارئة والدورية) | 294-300 |
| **`resolved_at_intake_requires_structured_problem`** | 301-304 |
| `triage_notes_required` | 305 |
| `invalid_triage_outcome` (القيمة ليست في `service_request_resolve_at_intake_emergency_maintenance`) | 371-385 |

- **للجهاز الخارجي:** «حل في الاستلام» مستحيل دائماً. السبب الحلقة نفسها في §1: لا جهاز، فلا عطل.
- **لجهاز الشركة:** يفشل إن لم يُضَف عطل منظم أو لم يُستلم الطلب (claim).
- **الدستور يخالف الكود:** SR-R005 (`features/tasks/maintenance.md:236`) يشترط الاستلام والمستفيد والملاحظات والنتيجة فقط، لا جهازاً ولا عطلاً.
- **الرسالة غير مفهومة:** الواجهة لا تترجم هذه الرموز، فيرى المستخدم خطأً عاماً أو الرمز نفسه.

**ما يحتاج القاعدة** (احتمال ثانوي): `triage_outcome` من نوع `VARCHAR(50)` (`migrations/240`، السطر 76). فإن أضاف الأدمن قيمة أطول من 50 حرفاً فشل الحفظ بخطأ 500.
```sql
SELECT id, value, length(value) FROM system_lists
WHERE category = 'service_request_resolve_at_intake_emergency_maintenance';
```

---

## 3. طلب صيانة دورية من التطبيق «لم يُستلم»

**البلاغ:** 09/12: «من حساب تطبيق زبون باسمي: تم طلب صيانة دورية، لم يتم استلام الطلب. تم إرسال طارئة، تم استلام الطلب».

**موجودة؟** مرجّحة، وتحتاج القاعدة. استقبال الطلبات لا يفحص حالة الجهاز ولا العقد، ويقبل الأجهزة الخارجية. وكل رفض صريح يُرجع للتطبيق رمز خطأ. يبقى ثلاثة احتمالات صامتة، من الأرجح:

1. **موظف المركز لا يرى طلبات الدورية.**
   - قائمة الطلبات تعرض كل نوع لمن يملك صلاحية عرضه فقط (`routes/serviceRequests.ts:1074-1122`).
   - الدورية تحتاج `periodic_maintenance.view`. الهجرة `414_periodic_maintenance_service_request_v1.sql` تنشئ الصلاحية ولا تمنحها لأي دور («receive no review/view/decision access implicitly»، حوالي السطر 169)، ولا توجد هجرة أخرى تمنحها.
   - أما الطارئة فتظهر بـ `service_requests.view`.
   - هذا يطابق البلاغ تماماً: الطارئة ظهرت والدورية لا.
   - أيضاً: صاحب نطاق `BRANCH` لا يرى طلباً `branch_id` فيه فارغ (السطر 1117). والدورية من التطبيق تبقى بلا فرع إذا فشل تحديده من الجهاز والمستفيد والموقع (`mobilePeriodicMaintenanceIntake.ts:104-106`).
2. **دمج صامت.** إذا وُجد طلب دورية للجهاز نفسه بحالة `received` أو `in_review`، لا يُنشأ طلب جديد، ويُعاد للتطبيق `201` برقم الطلب القديم مع `activeRequestExists: true` (`mobilePeriodicMaintenanceIntake.ts:115-134`).
3. **أخطاء ظاهرة للتطبيق:** `409 open_request_exists`، و`429 daily_request_quota_reached` (`mobileIntakeThrottle.ts`)، و`404 periodic_maintenance_reason_not_found` إن خلت قائمة الأسباب.

**ما يحتاج القاعدة:**
```sql
SELECT r.name, g.scope_type FROM role_permission_grants g
JOIN permissions p ON p.id = g.permission_id JOIN roles r ON r.id = g.role_id
WHERE p.key = 'periodic_maintenance.view';

SELECT id, status, branch_id, installed_device_id, device_source, created_at
FROM service_requests
WHERE request_type = 'periodic_maintenance' AND channel = 'mobile_app'
  AND created_at::date = '2026-12-09';
```
إن وُجد الطلب في الاستعلام الثاني ولم يظهر في الاستعلام الأول دور الموظف، فالسبب هو الأول.

---

## 4. عنوان تركيب الجهاز الخارجي يفرض الحي ولا يقبل الناحية

**البلاغ:** 17/11 (Saleh): «الأجهزة الخارجية / لسا عنوان تركيب فارض الحي وما عم يقبل ناحية».

**موجودة؟** نعم، مؤكدة من الكود، ولم تُصلَح بعد البلاغ.

- **السبب: فحص قديم في الواجهة.** في تبويب أجهزة الزبون، زر «جهاز خارجي»، في `saveExternalDevice`:
  - `packages/web/src/pages/clientProfile/DevicesTab.tsx:361-362`: `if (!externalGeoSelection.neighborhoodId) { setExternalError('عنوان التركيب يجب ان يكون على مستوى الحي.')`.
  - المنتقي في النافذة نفسها يسمح باختيار الناحية (`GeoSmartSearch … minSelectableLevel={3}`، السطور 165-174). فعند اختيار ناحية يمتلئ `subId` ويبقى `neighborhoodId` فارغاً، فيمنع الفحص الحفظ.
  - الدالة الصحيحة `isInstallationGeoSelected` مستوردة في السطر 18 ولا تُستعمل.
  - البيانات المرسلة صحيحة أصلاً: السطر 377 يرسل `deepestGeoId(...)`، أي الحي وإلا الناحية.
- **الخادم لا يفرض الحي.** `POST /installed-devices/external` (`routes/installedDevices.ts:411-416`) يستعمل `isInstallationGeoLevel` من `packages/api/lib/installationGeoLevel.ts:17-23`، وهي تقبل المستويين 3 و4. والتعليق هناك يذكر السبب: 2158 من 2232 ناحية بلا أحياء. بقيت فقط رسالة خطأ قديمة في `installedDevices.ts:337` نصها "Installation neighborhood is required".
- **غير متأثر:** إنشاء الجهاز الخارجي داخل طلب الخدمة (`NewServiceRequestModal.tsx:267-271`) يشترط المحافظة والعنوان التفصيلي فقط.
- **ملاحظة جودة بيانات:** الجهاز المُنشأ في الترقية يأخذ موقع الطلب كما هو، بلا فحص مستوى (`promoteService.ts:603-657`). فقد يُسجَّل على مستوى محافظة أو منطقة.
- **الدستور يخالف الكود:** ما زال يذكر مستوى الحي في `domains/geo-units.md:18` و`:152` (ومعه رمز `installation_geo_not_neighborhood` غير الموجود في الكود)، وفي `standards/permissions-engineering-standard.md:148, 158, 415`. لا يوجد قرار مكتوب للتغيير إلى المستويين 3 و4.

---

## 5. «الجهاز خارج الخدمة» في التطبيق

**البلاغ:** جزء من بلاغ 09/12: «الجهاز خارج الخدمة؟؟».

**موجودة؟** هذا وصف لحالة الجهاز، وليس خللاً في الاستقبال.
- «خارج الخدمة» تسمية الحالة `out_of_service` (`components/devices/DeviceStatusBadge.tsx:19`، `DeviceOverviewStrip.tsx:49`، `InstalledDevicesList.tsx:62`). التطبيق يستلم الحالة الخام (`routes/appDevices.ts:38,110`)، وتسميات التطبيق ليست في هذا المستودع.
- الكود الوحيد الذي يكتب `out_of_service` هو نتيجة فصل ناجحة (`disconnected_successfully` أو `requires_retrieval`، في `visitTaskResultReflection.ts:990,997,4529-4532`). والخطوة نفسها تلغي الدوريات المفتوحة (DEC-031 D11).
- الأجهزة المُنشأة من طلب أو في الترقية تُسجَّل `active` (`promoteService.ts:645`).
- الاستقبال والترقية لا يفحصان حالة الجهاز، فهذه الحالة **ليست** سبب فشل الترقية في §1. لكنها تمنع لاحقاً تسجيل نتيجة طارئة ناجحة (`deviceTaskEligibilityGuard.ts:166`).

**ما يحتاج القاعدة:** حالة جهاز هذا الزبون وتاريخها:
```sql
SELECT id, status, device_source, updated_at FROM installed_devices WHERE customer_id = :client_id;
```

---

## 6. «التعامل مع جهاز خارجي»

**البلاغ:** 19/11 (Saleh)، والتفاصيل في صورة غير متاحة.

**لا يمكن الحكم.** لا يظهر في الكود خلل عام آخر يفسّر هذا العنوان وحده. قد يكون أحد البلاغات أعلاه، وأرجحها §4 لأنه السبب الرئيسي لفشل نموذج الجهاز الخارجي اليوم. **يحتاج الصورة.**

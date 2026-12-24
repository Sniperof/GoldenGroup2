# دستور الكيان: العقود والعمليات المالية (Contracts Domain Constitution)

> **الحالة (Status):** Active Draft / Authoritative  
> **المرجع الأعلى للكيان `contracts` وكافة الجداول والعمليات المالية والتشغيلية الملحقة به** (البنود، الدفعات، الأقساط، والديون المستحقة).

---

## 1. هوية الكيان (Entity Identity)

- **الاسم العربي:** العقد / عقد المبيعات والصيانة
- **الاسم الإنجليزي:** Contract
- **اسم الجدول:** `contracts`
- **الوصف:** السجل التجاري الحاكم لعملية بيع وتركيب أجهزة تنقية المياه وتقديم خدمات الصيانة. يمثل الاتفاق المالي والقانوني الملزم بين الشركة والزبون. كل عقد يتضمن جهازاً رئيسياً واحداً على الأقل، ومجموعة من قطع الغيار أو الملحقات الاختيارية، وتفاصيل الدفعات المالية والأقساط المستحقة، كما يطلق تلقائياً دورات المهام الميدانية كالتوصيل والتركيب.
- **الأهمية والأمان:** الكيان الأكثر تعقيداً وأهمية في النظام المالي والتشغيلي. أي خلل في بياناته يؤثر مباشرة على حسابات الأرباح والخسائر، ديون العملاء، وجداول الفنيين. لا يمكن تعديل معالمه المالية الحساسة إلا بموافقة وبصلاحيات مشرف الفرع أو الإدارة.
- **الجداول الفرعية والملحقة (Sub-Entities):**
  1. `contract_line_items` (بنود العقد من أجهزة وقطع وإكسسوارات ورسوم).
  2. `contract_payment_entries` (سجل الدفعات المقبوضة نقدياً أو إلكترونياً أو بالتبادل).
  3. `contract_installments` (جدولة الأقساط المحددة وتواريخ استحقاقها).
  4. `dues` (سجل الذمم والديون والمتابعات المالية الجارية).

---

## 2. معجم الجداول والحقول (Table & Field Dictionary)

### 2.1 جدول العقود الرئيسي `contracts`

يخزن البيانات الحاكمة للاتفاق والصفقة والبيانات القانونية للمشتري وتتبع تسليم وتركيب الجهاز.

| الحقل (Field) | النوع (SQL Type) | NULL? | DEFAULT | Constraints | الوصف والشرح بالعربية | مثال واقعي (Example) |
|---|---|---|---|---|---|---|
| `id` | `SERIAL` | ❌ | — | `PRIMARY KEY` | المعرف الفريد التلقائي للعقد بقاعدة البيانات | `4025` |
| `contract_number` | `VARCHAR(100)` | ✅ | — | `UNIQUE` | الرقم الفريد التشغيلي للعقد (يولد بصيغة مميزة) | `"C-2026-00054"` |
| `customer_id` | `INTEGER` | ✅ | — | `FK → clients(id) ON DELETE SET NULL` | معرف الزبون مالك العقد في جدول العملاء | `1024` |
| `customer_name` | `VARCHAR(255)` | ✅ | — | — | لقطة لاسم الزبون وقت توقيع العقد (Denormalized) | `"أحمد محمد علي"` |
| `contract_date` | `VARCHAR(50)` | ✅ | — | — | تاريخ تحرير وتوقيع العقد النصي | `"2026-05-24"` |
| `source_visit` | `VARCHAR(255)` | ✅ | — | — | (Legacy) معرف زيارة المبيعات المسببة للعقد | `"visit-1025"` |
| `source_visit_id` | `INTEGER` | ✅ | — | `FK منطقي → field_visits(id)` | الزيارة الموحدة التي بدأ منها العقد؛ يثبتها الخادم في مسار تفاصيل الزيارة | `2051` |
| `device_model_id` | `INTEGER` | ✅ | — | `FK → device_models(id) ON DELETE SET NULL` | معرف موديل الجهاز الرئيسي المبيع | `5` |
| `device_model_name` | `VARCHAR(255)` | ✅ | — | — | اسم موديل الجهاز وقت البيع (لقطة بيانات) | `"فلتر جولد ستار 5 مراحل"` |
| `serial_number` | `VARCHAR(255)` | ✅ | — | — | الرقم التسلسلي الفريد للجهاز المركب فعلياً | `"GS99281744"` |
| `maintenance_plan` | `VARCHAR(10)` | ✅ | — | — | الخطة الدورية المعتمدة للصيانة والزيارات | `"annual"` / `"semi"` |
| `base_price` | `NUMERIC` | ✅ | `0` | — | السعر الإجمالي الأساسي لخطوط البنود دون خصومات | `150000.00` |
| `final_price` | `NUMERIC` | ✅ | `0` | — | السعر النهائي بعد احتساب الخصومات والتسويات | `135000.00` |
| `payment_type` | `VARCHAR(50)` | ✅ | `'cash'` | — | نوع السداد التجاري (نقدي، أقساط، مختلط) | `"installments"` |
| `down_payment` | `NUMERIC` | ✅ | `0` | — | قيمة الدفعة الأولى المسددة عند تحرير العقد | `35000.00` |
| `installments_count`| `INTEGER` | ✅ | `0` | — | عدد الأقساط المجدولة المتفق عليها | `12` |
| `delivery_date` | `VARCHAR(50)` | ✅ | — | — | تاريخ التوصيل المتفق عليه والتوصيل الفعلي | `"2026-05-25"` |
| `installation_date` | `VARCHAR(50)` | ✅ | — | — | تاريخ التركيب المتفق عليه والتركيب الفعلي | `"2026-05-28"` |
| `status` | `VARCHAR(50)` | ✅ | `'draft'` | `CHECK (status IN ...)` | حالة العقد العامة (`active`, `cancelled`, `temporary`) | `"active"` |
| `created_at` | `TIMESTAMPTZ` | ✅ | `NOW()` | — | تاريخ إنشاء السجل الفني بقاعدة البيانات | `"2026-05-24T20:15:00Z"` |
| `branch_id` | `INTEGER` | ✅ | — | `FK → branches(id) ON DELETE RESTRICT` | معرف الفرع المالك للعقد (قد يختلف عن فرع الزبون) | `3` |
| `sale_type` | `VARCHAR(30)` | ❌ | `'marketing'` | `CHECK (sale_type IN ...)` | نوع البيع التشغيلي التجاري (`tradein`, `retention`, `direct`) | `"direct"` |
| `sale_source` | `VARCHAR(50)` | ✅ | — | — | القناة الديناميكية المستقطبة للبيع (تطبيق، تواصل) | `"تطبيق"` / `"مباشر"` |
| `discount_id` | `INTEGER` | ✅ | — | `FK → device_discounts(id)` | معرف نسبة الخصم المطبق (Legacy) | `1` |
| `closing_employee_id`| `INTEGER` | ✅ | — | `FK → hr_users(id)` | معرف المستخدم المسؤول عن إغلاق وتأكيد البيع | `12` |
| `closing_date` | `TIMESTAMPTZ` | ✅ | — | — | تاريخ الإغلاق الفعلي وتأكيد العقد مبيعاتياً | `"2026-05-24T20:20:00Z"` |
| `invoice_notes` | `TEXT` | ✅ | — | — | ملاحظات الفاتورة والتسليم للعميل | `"التركيب مجاني بناء على عرض الصيف"` |
| `receipt_number` | `VARCHAR(100)` | ✅ | — | — | رقم إيصال القبض المالي للدفعة الأولى | `"R-99214"` |
| `installation_geo_unit_id`| `INTEGER`| ✅ | — | `FK → geo_units(id)` | معرف المنطقة السكنية الخاصة بموقع تركيب العقد | `123` |
| `installation_address_text`| `TEXT`| ✅ | — | — | عنوان تركيب العقد (قد يختلف عن عنوان الزبون) | `"المزة، بناية 5، طابق 2"` |
| `installation_lat` | `NUMERIC` | ✅ | — | — | الإحداثي الجغرافي للشمال لعنوان التركيب | `33.5138` |
| `installation_lng` | `NUMERIC` | ✅ | — | — | الإحداثي الجغرافي للشرق لعنوان التركيب | `36.2765` |
| `applied_device_discount_id`| `INTEGER`| ✅ | — | `FK → device_discounts(id)` | معرف الخصم المطبق المعياري النشط | `7` |
| `buyer_mother_name` | `VARCHAR(255)` | ✅ | — | — | اسم والدة المشتري كبيانات قانونية للعقد | `"فاطمة"` |
| `buyer_national_id_registry`| `VARCHAR(255)`| ✅ | — | — | القيد المدني للمشتري الموقع | `"دمشق"` |
| `buyer_national_id_issued_by`| `VARCHAR(255)`| ✅ | — | — | الجهة المانحة للبطاقة الشخصية | `"الميدان"` |
| `buyer_national_id_issue_date`| `DATE` | ✅ | — | — | تاريخ إصدار البطاقة الشخصية | `"2015-06-20"` |
| `buyer_national_id_box`| `VARCHAR(50)` | ✅ | — | — | رقم الخانة للمشتري | `"542"` |
| `buyer_birth_date` | `DATE` | ✅ | — | — | تاريخ ميلاد المشتري الفعلي | `"1990-05-15"` |
| `buyer_gender` | `VARCHAR(10)` | ✅ | — | — | جنس المشتري الموقع للتحقق القانوني | `"Male"` |
| `source_open_task_id`| `INTEGER` | ✅ | — | `FK → open_tasks(id)` | معرف المهمة التي تسببت في هذا العقد | `501` |
| `source_task_offer_id`| `BIGINT` | ✅ | — | `رابط منطقي → open_task_pre_offers(id)`| معرف العرض المقبول المحدد الذي اختير مصدراً للعقد؛ لا يوجد FK فعلي حالياً | `8014` |
| `sale_reference_number`| `VARCHAR(10)` | ✅ | — | — | رقم إسناد البيعة المتولدة من العروض | `"S-992"` |
| `contract_type` | `VARCHAR(30)` | ❌ | `'sale_contract'` | `CHECK (contract_type IN ...)` | طبيعة العقد المبرم (`sale_contract`, `maintenance_contract`) | `"sale_contract"` |
| `no_closing_reason_id`| `INTEGER` | ✅ | — | `FK → system_lists(id)` | معرف سبب عدم الإغلاق والتعليق | `102` |
| `sale_subtype` | `VARCHAR(30)` | ✅ | `'definitive'` | `CHECK (sale_subtype IN ...)` | نوع فرعي للبيع (`definitive`, `temporary`, `free`) | `"definitive"` |
| `device_status` | `VARCHAR(50)` | ✅ | `'pending_delivery'`| `CHECK (device_status IN ...)` | الحالة المادية والتركيبية للجهاز التابع للعقد | `"installed"` |
| `is_golden_warranty`| `BOOLEAN` | ❌ | `FALSE` | — | هل العقد مغطى بالكفالة الذهبية الإضافية؟ | `true` |
| `golden_warranty_end_date`| `DATE` | ✅ | — | — | تاريخ نهاية التغطية للكفالة الذهبية | `"2028-05-24"` |
| `contract_warranty_end_date`| `DATE` | ✅ | — | — | تاريخ نهاية الكفالة القياسية للمبيعات | `"2027-05-24"` |

---

### 2.2 جدول بنود العقد `contract_line_items`
يخزن تفاصيل القطع والأجهزة والخدمات المشمولة في فاتورة العقد الفردية.

| الحقل (Field) | النوع (SQL Type) | NULL? | DEFAULT | Constraints | الوصف والشرح بالعربية | مثال واقعي (Example) |
|---|---|---|---|---|---|---|
| `id` | `SERIAL` | ❌ | — | `PRIMARY KEY` | المعرف التلقائي للبند | `452` |
| `contract_id` | `INTEGER` | ❌ | — | `FK → contracts(id) ON DELETE CASCADE` | معرف العقد الرئيسي الحاضن للبند | `4025` |
| `item_type` | `VARCHAR(50)` | ❌ | — | `CHECK (item_type IN ...)` | نوع البند (`device`, `accessory`, `service_fee`) | `"device"` |
| `spare_part_id` | `INTEGER` | ✅ | — | `FK → spare_parts(id) ON DELETE SET NULL` | معرف القطعة في حال كان البند إكسسواراً أو قطع غيار | `12` |
| `description` | `VARCHAR(500)` | ✅ | — | — | وصف فني إضافي للبند | `"خرطوم توصيل إضافي 3 أمتار"` |
| `quantity` | `INTEGER` | ❌ | `1` | `CHECK (quantity > 0)` | الكمية المباعة للبند | `1` |
| `unit_price` | `NUMERIC` | ❌ | — | `CHECK (unit_price >= 0)` | سعر الوحدة للبند بالعملة المحلية | `135000.00` |
| `total_price` | `NUMERIC` | ❌ | — | `CHECK (total_price >= 0)` | السعر الإجمالي للبند (الكمية × السعر) | `135000.00` |
| `is_installed` | `BOOLEAN` | ✅ | `FALSE` | — | هل تم تركيب القطعة بالفعل للزبون؟ | `true` |
| `created_at` | `TIMESTAMPTZ` | ❌ | `NOW()` | — | تاريخ إنشاء السجل | `"2026-05-24T20:15:00Z"` |

---

### 2.3 جدول الدفعات المالية المباشرة `contract_payment_entries`
يخزن الدفعات المالية الفعلية المقبوضة لحساب هذا العقد (سواء كانت دفعة أولى أو دفعات أقساط لاحقة).

| الحقل (Field) | النوع (SQL Type) | NULL? | DEFAULT | Constraints | الوصف والشرح بالعربية | مثال واقعي (Example) |
|---|---|---|---|---|---|---|
| `id` | `SERIAL` | ❌ | — | `PRIMARY KEY` | المعرف الفريد للدفعة | `992` |
| `contract_id` | `INTEGER` | ❌ | — | `FK → contracts(id) ON DELETE CASCADE` | معرف العقد المسدد لحسابه | `4025` |
| `method` | `VARCHAR(50)` | ❌ | — | `CHECK (method IN ...)` | وسيلة السداد المعتمدة (نقدي، بوابات إلكترونية) | `"sham_cash"` / `"barter"` |
| `currency` | `VARCHAR(10)` | ❌ | `'SYP'` | — | عملة السداد الفعلية المقبوضة | `"SYP"` / `"USD"` |
| `amount_value` | `NUMERIC` | ❌ | — | `CHECK (amount_value >= 0)` | قيمة المبلغ المقبوض بالعملة المدخلة | `35000.00` |
| `exchange_rate` | `NUMERIC` | ✅ | — | `CHECK (exchange_rate > 0)` | سعر الصرف المعتمد في حال السداد بالعملة الأجنبية | `15000.00` |
| `amount_syp` | `NUMERIC` | ❌ | — | `CHECK (amount_syp >= 0)` | القيمة المعادلة بالليرة السورية للدين | `35000.00` |
| `reference_number` | `VARCHAR(255)` | ✅ | — | — | رقم مرجع المعاملة الإلكترونية أو البنكية | `"TX-992817"` |
| `barter_name` | `VARCHAR(255)` | ✅ | — | — | اسم السلعة المقبوضة في حال السداد بالتبادل المقايض | `"مضخة مياه مستعملة"` |
| `barter_value_syp`| `NUMERIC` | ✅ | — | `CHECK (barter_value_syp >= 0)` | القيمة المقدرة بالليرة السورية للمقايضة | `5000.00` |
| `received_by_employee_id`| `INTEGER`| ✅ | — | `FK → hr_users(id)` | معرف الموظف الذي استلم وقبض المبلغ | `12` |
| `received_at` | `TIMESTAMPTZ` | ❌ | `NOW()` | — | تاريخ الاستلام والقبض الفعلي | `"2026-05-24T20:15:00Z"` |
| `notes` | `TEXT` | ✅ | — | — | ملاحظات محاسبية إضافية للدفعة | `"دفعة نقدية كجزء من القسط الأول"` |

---

### 2.4 جدول الأقساط المتفق عليها `contract_installments`
يخزن تفاصيل الأقساط وتواريخ استحقاقها وجدولتها المالية المتفق عليها في عقد البيع بالتقسيط.

| الحقل (Field) | النوع (SQL Type) | NULL? | DEFAULT | Constraints | الوصف والشرح بالعربية | مثال واقعي (Example) |
|---|---|---|---|---|---|---|
| `id` | `SERIAL` | ❌ | — | `PRIMARY KEY` | المعرف الفريد للسطر | `1201` |
| `contract_id` | `INTEGER` | ❌ | — | `FK → contracts(id) ON DELETE CASCADE` | معرف العقد المقسط | `4025` |
| `installment_number`| `INTEGER` | ❌ | — | `UNIQUE (contract_id, inst_num)` | رقم ترتيب القسط المتفق عليه | `1` |
| `due_date` | `DATE` | ❌ | — | — | تاريخ استحقاق القسط القانوني | `"2026-06-24"` |
| `amount_syp` | `NUMERIC` | ❌ | — | `CHECK (amount_syp >= 0)` | المبلغ المطلوب سداده بالقسط بالليرة السورية | `8333.00` |
| `status` | `VARCHAR(50)` | ❌ | `'pending'` | `CHECK (status IN ...)` | حالة القسط الحالية (حروف صغيرة: `pending`, `paid`, `partial`, `overdue`) | `"pending"` |
| `paid_amount` | `NUMERIC` | ❌ | `0` | — | المبالغ الإجمالية المسددة من هذا القسط | `0` |
| `remaining_balance`| `NUMERIC` | ❌ | `0` | — | المتبقي غير المسدد من قيمة القسط | `8333.00` |
| `confirmed` | `BOOLEAN` | ❌ | `FALSE` | — | هل تم تأكيد واعتماد القسط تشغيلياً من المشرف؟ | `true` |

---

### 2.5 جدول الديون والذمم المستحقة `dues`
يمثل السجل التاريخي والتشغيلي للمتابعات والديون المستحقة والذمم الجاري تحصيلها ومتابعتها تسويقياً وهاتفياً.

| الحقل (Field) | النوع (SQL Type) | NULL? | DEFAULT | Constraints | الوصف والشرح بالعربية | مثال واقعي (Example) |
|---|---|---|---|---|---|---|
| `id` | `SERIAL` | ❌ | — | `PRIMARY KEY` | المعرف الفريد للمستحق المالي | `3042` |
| `contract_id` | `INTEGER` | ❌ | — | `FK → contracts(id) ON DELETE CASCADE` | معرف العقد صاحب المديونية | `4025` |
| `type` | `VARCHAR(50)` | ❌ | — | — | تصنيف الدين (قسط، صيانة، رسوم تركيب) | `"installment"` / `"maintenance"` |
| `scheduled_date` | `VARCHAR(50)` | ✅ | — | — | التاريخ المخطط الأصلي لتحصيل الدين | `"2026-06-24"` |
| `adjusted_date` | `VARCHAR(50)` | ✅ | — | — | التاريخ المعدل المتفق عليه تشغيلياً مع العميل | `"2026-06-28"` |
| `original_amount` | `NUMERIC` | ✅ | `0` | — | القيمة الأصلية الكاملة للدين | `8333.00` |
| `remaining_balance`| `NUMERIC` | ✅ | `0` | — | المبلغ المتبقي المستحق للتحصيل | `8333.00` |
| `assigned_telemarketer_id`| `INTEGER`| ✅ | — | — | الموظف المسؤول هاتفياً عن متابعة التحصيل | `15` |
| `status` | `VARCHAR(50)` | ✅ | `'Pending'` | `CHECK (status IN ...)` | حالة الدين (حروف ميكرو كابيتال: `Pending`, `Partial`, `Paid`, `Overdue`) | `"Pending"` |
| `escalated` | `BOOLEAN` | ✅ | `FALSE` | — | هل تم تصعيد الدين لعدم الالتزام أو الرفض؟ | `false` |

---

## 3. القيود والقواعد (Constraints & Business Rules)

### 3.1 قيود ومحددات قاعدة البيانات (Database Constraints)
- **Cascade Deletion:** تتمتع الجداول الفرعية (`contract_line_items`, `contract_payment_entries`, `contract_installments`, `dues`) بقيد ربط خارجي `ON DELETE CASCADE` مع الجدول الرئيسي `contracts` مما يؤدي لحذف كافة السجلات الفرعية أوتوماتيكياً بمجرد حذف العقد صراحة (Hard-delete).
- **Status Constraints:** 
  - حظر حالات العقد العامة خارج قيم: `CHECK (status IN ('active', 'cancelled', 'temporary'))`.
  - حظر تصنيفات الدفعة النقدية خارج وسائل السداد الرسمية: `CHECK (method IN ('cash', 'sham_cash', 'syriatel_cash', 'mtn_cash', 'alharam', 'bank_transfer', 'barter', 'usd_cash'))`.
  - حظر حالات الأقساط الفردية خارج: `CHECK (status IN ('pending', 'paid', 'partial', 'overdue'))`.
  - حظر حالات الديون المستحقة خارج: `CHECK (status IN ('Pending', 'Partial', 'Paid', 'Overdue'))`.

### 3.2 قواعد العمل البرمجية والتشغيلية (Business Rules)

#### BR-1: تتبع دورة الحياة المادية للجهاز المبيع (Device Lifecycle & Auto-Tasks)
تتميز عقود البيع التابعة للأجهزة (`contract_type = 'sale_contract'`) بمسار تتبع صارم ومحدد لعمليات النقل والتركيب الفني للموقع الجغرافي للزبون (`device_status`):
1. **قيد التوصيل (`pending_delivery`):** الحالة الافتراضية فور تحرير العقد بنجاح.
   - **المنطق البرمجي المطبق:** يقوم الـ API تلقائياً بإنشاء مهمة توصيل مفتوحة (`open_tasks` من نوع `device_delivery` وعائلة `delivery` وتخصيص تاريخ توصيل محدد) في قاعدة البيانات لصالح الفنيين.
2. **تم التوصيل (`delivered`):** عند إتمام الفني لمهمة التوصيل وتأكيدها.
   - **المنطق البرمجي المطبق:** يتحول وضع الجهاز تلقائياً لـ `delivered` ويطلق النظام تلقائياً مهمة التركيب التالية (`device_installation`).
3. **تم التركيب (`installed`):** عند إتمام الفني لمهمة التركيب والتشغيل الفعلي.
   - **المنطق البرمجي المطبق:** يتحول وضع الجهاز لـ `installed`. تركيب الملحقات مصدره نتيجة المهمة، لا علم `is_installed` في البند ([BR-7](./devices-maintenance.md)).
4. **فعال (`active`):** الحالة النهائية للجهاز والتي تفيد بنجاح التركيب والتفعيل الفني لتبدأ دورات كفالة الصيانة الذهبية والقياسية.

#### BR-2: الاحتساب المحاسبي التلقائي للقيمة النهائية (Contract Price Recalculation)
يتم احتساب القيمة الإجمالية للعقد تشغيلياً كالتالي:
- `base_price` = حاصل جمع المجموع الفردي لكافة البنود (`contract_line_items.total_price`).
- `final_price` = السعر الأساسي `base_price` مطروحاً منه قيمة الخصم المعياري المطبق في جدول `device_discounts` (في حال إرسال `applied_device_discount_id` صراحة). يتم التخزين المباشر للمبالغ النهائية وتحديث العقد.

#### BR-3: شروط أنماط السداد التجاري (Payment Type Conditions)
1. **النقدي (`cash`):** يجب أن تتطابق قيمة الدفعة الأولى المقبوضة `down_payment` مع القيمة النهائية للعقد `final_price` بالتمام، مع تصفير عدد الأقساط مجتمعة.
2. **التقسيط (`installments`):** تكون قيمة الدفعة الأولى `down_payment` أقل من قيمة العقد النهائية `final_price` بالتمام، ويجب تزويد الخادم بمصفوفة الأقساط المتفق عليها والتواريخ المستحقة بدقة لإنشاء سجلات الأقساط والديون.

#### BR-4: استقلالية الفروع التامة للعقود (Branch Independence - GAP-006)
- يتم تخزين قيد فريد `branch_id` صريح على مستوى العقد مستقلاً تماماً عن فرع تسجيل الزبون الأصلي.
- يخدم هذا المنطق تتبع مبيعات الفرع الذي أنشأ ووقع الفاتورة تشغيلياً ومالياً بغض النظر عن سكن الزبون.
- عمليات الفلترة والاستعلام لقائمة العقود (`GET /api/contracts`) لمسؤولي فروع محددين يتم تصفيتها بصرامة بناءً على `contracts.branch_id` ولا تقرأ فرع الزبون الموثق.

#### BR-5: ترقيات العملاء لدورة الحياة (Lifecycle Promotion Hook)
عند **اعتماد** أول عقد مبيعات وتحويله إلى `active`، يقوم الـ API ضمن معاملة الاعتماد باستدعاء دالة الترقية (`promoteClientToLifecycleStatus`) لترقية وضع الزبون في قاعدة البيانات إلى عميل نشط يملك أجهزة ومبيعات (`OP`). حفظ العقد كمسودة لا يرقّي دورة حياة الزبون ولا ينشئ جهازاً مركباً أو مهاماً تشغيلية.

#### BR-6: تأكيد الأقساط الجماعي (Mass Installment Confirmation)
عند إنشاء مصفوفة أقساط غير مؤكدة، يظل بإمكان المشرف تعديل قيمها وإعادتها. بمجرد استدعاء مسار التأكيد (`POST /api/contracts/:id/installments/confirm`):
- يتم تحويل كافة الأقساط للحالة `confirmed = TRUE` لتصبح التزامات مالية نهائية غير قابلة للتعديل العشوائي من واجهة العميل العادية.

#### BR-7: نظام الكفالات المزدوجة (Dual Warranty System)
يدعم كل عقد بيع نوعين مستقلين من الكفالة:

**كفالة العقد القياسية (`contract_warranty_end_date`):**
- مصدرها: العقد نفسه عند إنشائه.
- آلية الحساب: يختار المستخدم فترة من `[6، 12، 24، 36 شهرًا]` في نموذج الإنشاء، يحسب الـ API تلقائياً: `contract_warranty_end_date = contract_date + warrantyMonths`.
- تُطبّق على جميع عقود البيع بصرف النظر عن نوع الجهاز.

**الكفالة الذهبية (`is_golden_warranty` + `golden_warranty_end_date`):**
- الشرط المسبق: الجهاز يجب أن يدعمها (`device_models.is_golden_warranty = TRUE`).
- الفترات المتاحة: مخزّنة على موديل الجهاز كـ `golden_warranty_periods: [{months, label}]` (بنية object بعد migration 186).
- مصدرها: **إيصال ينشأ كنتيجة لمهمة تسليم كفالة ذهبية** — وليس عند إنشاء العقد.
- آلية التطبيق (DEC-CT-16 وDEC-CT-17): نتيجة مهمة «عرض كفالة ذهبية» تُنشئ سطراً `golden` في `device_warranties` يصبح فعّالاً بتاريخ الوصل وينتهي بعد المدة المختارة. `installed_devices.golden_warranty_end_date` صار حقلاً مشتقاً من أحدث كفالة ذهبية فعّالة، لا مصدر حقيقة.
- **✅ الجزء الثالث من BR-7 منفَّذ** عبر CT-IMPL-017 — راجع GAP-094.

**منطق الأولوية في `customerCalls.ts`:**
```sql
WHEN c.is_golden_warranty = TRUE THEN 'golden_warranty'
ELSE 'contract_warranty'
```
الذهبية تحل محل القياسية — النظام يعمل بمبدأ "إما/أو" حالياً.

#### BR-8: منشأ العقد من الزيارة والمهمة والعرض

1. `source_visit_id` و`source_open_task_id` و`source_task_offer_id` ليست حقلاً واحداً ولا تحمل المعنى نفسه.
2. يظهر بدء الإنشاء من تفاصيل الزيارة بعد نتيجة `device_demo` ذات عرض مقبول واحد على الأقل؛ وعند البدء يثبت الخادم الزيارة والزبون والفرع والمهمة ولا يقبل تبديلها من الحمولة.
3. `source_task_offer_id` اختياري. يجوز حفظ عقد بلا عرض حتى لو احتوت المهمة عروضاً مقبولة.
4. إذا أرسل العرض، يجب أن يكون `accepted`، تابعاً للمهمة والزيارة والزبون والفرع نفسها، وغير مستخدم في عقد حي آخر.
5. لكل عرض مقبول عقد حي واحد كحد أقصى. إلغاء/استبعاد العقد يحرر العرض وفق سياسة التفرّد المعتمدة في GAP-082.
6. قبول العرض وحده لا ينشئ عقداً ولا يطلق مهام التسليم أو التحصيل؛ الأثر التشغيلي يبدأ من العقد الفعلي حسب دورة حياته.
7. العقود اليدوية أو المهاجرة أو المحقونة مباشرة قد تحمل NULL في أي من روابط المصدر. هذه ليست مخالفة تلقائية، ولا يجوز backfill تخميني أو رفضها عند القراءة/التعديل لمجرد نقص روابط تاريخية. الحراس الصارمة تطبق على الكتابات الجديدة بحسب سياقها.
8. العقد المرتبط بعرض يحمل شروطه مقفلة: الجهاز والحسم والبنود والسعر وطريقة الدفع ومجموع الدفعة الأولى والأقساط (DEC-CT-26).

---

## 4. العلاقات (Relationships)

### 4.1 مخطط العلاقات الكيانية (Entity Relationship Map)

```mermaid
erDiagram
    contracts {
        SERIAL id PK
        VARCHAR contract_number UK
        INTEGER customer_id FK
        INTEGER device_model_id FK
        INTEGER branch_id FK
        INTEGER closing_employee_id FK
        INTEGER applied_device_discount_id FK
        INTEGER source_open_task_id FK
        INTEGER source_visit_id FK
        BIGINT source_task_offer_id FK
        VARCHAR device_status
    }
    clients {
        INTEGER id PK
        VARCHAR name
    }
    branches {
        INTEGER id PK
        VARCHAR name
    }
    device_models {
        INTEGER id PK
        VARCHAR name
    }
    hr_users {
        INTEGER id PK
        VARCHAR name
    }
    contract_line_items {
        INTEGER id PK
        INTEGER contract_id FK
        INTEGER spare_part_id FK
    }
    contract_payment_entries {
        INTEGER id PK
        INTEGER contract_id FK
        INTEGER received_by_employee_id FK
    }
    contract_installments {
        INTEGER id PK
        INTEGER contract_id FK
    }
    dues {
        INTEGER id PK
        INTEGER contract_id FK
    }
    open_tasks {
        INTEGER id PK
        INTEGER contract_id FK
    }
    visit_tasks {
        INTEGER id PK
        INTEGER contract_id FK
    }

    contracts ||--o{ contract_line_items : "contains"
    contracts ||--o{ contract_payment_entries : "paid_via"
    contracts ||--o{ contract_installments : "scheduled_in"
    contracts ||--o{ dues : "demands"
    contracts }o--|| clients : "for"
    contracts }o--|| device_models : "specifies"
    contracts }o--|| branches : "recorded_at"
    contracts }o--|| hr_users : "closed_by"
    contracts ||--o{ open_tasks : "auto_generates"
    contracts ||--o{ visit_tasks : "audited_in"
```

### 4.2 تفاصيل الجداول المرتبطة والاعتماديات

| الجدول المرتبط | نوع العلاقة (Relationship) | سلوك الحذف (ON DELETE) | الوصف التشغيلي |
|---|---|---|---|
| `clients` | `N:1` | `SET NULL` | العميل المستفيد ومالك العقد (تصفير المرجع يحفظ العقد مالياً). |
| `branches` | `N:1` | `RESTRICT` | الفرع التشغيلي المنشئ والمالك للعقد (يمنع الحذف لاستقرار التقارير). |
| `device_models` | `N:1` | `SET NULL` | الموديل الأساسي للجهاز المبيع في الصفقة. |
| `contract_line_items`| `1:N` | `CASCADE` | قائمة بنود وتفاصيل محتويات فاتورة العقد الفنية والمالية. |
| `contract_payment_entries`| `1:N`| `CASCADE` | تاريخ المقبوضات المالية للدفعة الأولى أو أقساط العقد. |
| `contract_installments`| `1:N`| `CASCADE` | جدول تواريخ ومبالغ الأقساط المخططة للاستحقاق للعملاء. |
| `dues` | `1:N` | `CASCADE` | كشوفات الديون الجاري متابعتها تسويقياً للتحصيل الهاتفي. |
| `open_tasks` | `1:N` | `SET NULL` | المهام التلقائية المتولدة عن البيع (التسليم والتركيب). |
| `visit_tasks` | `1:N` | `SET NULL` | زيارات الصيانة الدورية وتغيير الفلاتر المرتبطة بجهاز العقد لاحقاً. |
| `field_visits` كمصدر | `N:1` اختياري | يحفظ تاريخ العقد | الزيارة التي بدأ منها إنشاء العقد؛ لا تعني أن اختيار عرض كان إلزامياً. |
| عرض مهمة الجهاز كمصدر | `0..1:1` للعقد و`0..1` عقد حي للعرض | اختياري | عند وجوده يخضع لتطابق الحالة والمهمة والزبون والفرع ولحارس منع البيع المزدوج. |

---

## 5. آلة الحالات (State Machine)

### 5.1 حالة العقد العامة (Contract Status Lifecycle)

```
       [draft] (تحرير مسودة العقد)
          │
          ├─────────────────────────► [cancelled] (إلغاء وفسخ العقد)
          │                               ▲
          ▼                               │
       [active] (العقد فعال وقيد التنفيذ)───┤
          │                               │
          ▼                               │
       [completed] (العقد منتهي بالكامل)─┘
```

*ملاحظة هامة:* هجرة `126` استبدلت القيود مؤقتاً لتصبح `CHECK (status IN ('active', 'cancelled', 'temporary'))` لكن الكود والتطبيق يتعامل تاريخياً وبقوائم البحث مع حالات `completed` و `draft` للتحقق.

### 5.2 آلة حالة الجهاز المبيعة (Device Status Sub-lifecycle)

يتم ترقية حالة الجهاز المركب بناءً على تأكيد مهام الفنيين الميدانيين:

```
[pending_delivery] (بانتظار التوصيل)
       │
       │ (اكتمال مهمة التوصيل device_delivery)
       ▼
   [delivered] (تم التوصيل ومغلف بالكامل)
       │
       │ (اكتمال مهمة التركيب device_installation)
       ▼
   [installed] (تم التركيب والتشغيل الأولي وتعيين البند كمركب)
       │
       │ (التأكيد والتفعيل الفني لخدمة الزبون)
       ▼
    [active] (الجهاز فعال وتعمل كفالته)
```

---

## 6. صلاحيات الوصول (Permission Matrix)

يتم تنظيم صلاحيات الوصول لبيانات العقود والتحصيل بصرامة عبر معالجة التحقق للـ Middleware:

| المفتاح (Permission Key) | الاسم العربي للصلاحية | النطاقات المدعومة (Scopes) | الوصف الأمني والتشغيلي |
|---|---|---|---|
| `contracts.view_list` | عرض قائمة العقود | `GLOBAL`, `BRANCH` | استعلام وعرض العقود وتفاصيلها الحساسة والفواتير الملحقة. |
| `contracts.create` | إنشاء عقد جديد | `GLOBAL`, `BRANCH` | تحرير وإنشاء عقد وإطلاق المهام والذمم المالية. |
| `contracts.edit` | تعديل العقد | `GLOBAL`, `BRANCH` | تعديل الحقول غير المالية، وإدراج الدفعات والأقساط وتأكيدها. |
| `contracts.delete` | حذف العقد | `GLOBAL`, `BRANCH` | حذف فيزيائي حاد للعقد والبنود والدفعات والأقساط المتولدة. |
| `contracts.close` | تسكير العقد واعتماده | `GLOBAL`, `BRANCH` | **البوابة الوحيدة للتسكير** (مسودة→فعال) عبر `/approve` و`/reject`. وحّدت 299 عليها وحذفت `contracts.approve` المكرّر. |
| `contracts.assign_sale_owner` | نسبة البيعة لموظف آخر | `GLOBAL`, `BRANCH` | نسبة البيعة لموظف غير المُدخِل. الاختصار يسمح بلا صلاحية إذا طابق `employee_id` للمستخدم. |

**الأساس المعتمد (baseline) — هجرة 299، 2026-06-17:**

| الدور | view | create | edit | delete | close | assign_sale_owner |
|---|:--:|:--:|:--:|:--:|:--:|:--:|
| سوبر أدمن (SYSTEM_ADMIN) | كل ✅ (تجاوز بعلم `is_super_admin`) | كل | كل | كل | كل | كل |
| مدير الشركة (company_manager) | GLOBAL | GLOBAL | GLOBAL | GLOBAL | GLOBAL | GLOBAL |
| مدير الفرع (branch_manager) | BRANCH | BRANCH | BRANCH | BRANCH | BRANCH | BRANCH |
| المشرفة (supervisor) | BRANCH | BRANCH | BRANCH | — | — | — |

### 6.1 منطق التحقق الأمني المطبق
- **GLOBAL Scope:** يتيح عرض وإدارة العقود لكافة الفروع. ويشمل العامل GLOBAL غير السوبر-أدمن (مدير الشركة): يمرّر سياق الفرع عبر `X-Branch-Id` (فلتر الإدارة داخل الصفحة، إذ يُخفى المبدّل الجانبي للعامل GLOBAL)، والخادم يبقى الحارس عبر `allowedBranchIds`. الإنشاء يُلزَم باختيار فرع صريح (لا سقوط صامت للفرع الأساسي).
- **BRANCH Scope:** يسمح باستعلام وإدارة العقود التي يتطابق حقل `c.branch_id` الخاص بها صراحة مع فروع الموظف المصرحة بالـ JWT. يمنع تعديل أو حذف أي عقد خارج فروع الموظف التشغيلية بترميز `403`.
- **ملاحظة فنية هامة:** لا تدعم العقود نطاق الوصول الشخصي `ASSIGNED` في قاعدة البيانات (حيث حصرتها الهجرة `054` بـ `GLOBAL` و `BRANCH` فقط لسرية العمليات المالية وتجنب تشتت كشوف المبيعات).
- **إنشاء عقد من زيارة مسندة:** لا يضيف نطاق `ASSIGNED` إلى دومين العقود. يبقى المطلوب `contracts.create` بنطاق يسمح بفرع العقد، ثم تتحقق policy سياقية من الزيارة والمسؤول الفعلي عنها. يُجلب زبون الزيارة كسجل مفرد مثبت، لا عبر قائمة الزبائن العامة، ولا ينشأ عن ذلك حق عام على ملف الزبون.

---

## 7. عقد API (API Contract)

### 7.1 قائمة المسارات (Endpoints)

| الطريقة | المسار (Path) | الصلاحية المطلوبة | وصف الوظيفة والسلوك |
|---|---|---|---|
| **GET** | `/api/contracts` | `contracts.view_list` | جلب قائمة العقود المفحوصة والمفلترة حسب الفرع أو العميل مع Pagination. |
| **GET** | `/api/contracts/creation-context/visit/:visitId` | `contracts.create` + policy الزيارة | تجهيز سياق إنشاء عقد من زيارة: الزبون والمهمة المثبتان والعروض المقبولة غير المرتبطة بعقد حي. لا ينشئ عقداً ولا يوسّع صلاحية الزبون. |
| **GET** | `/api/contracts/customer-lookup?q=...` | `contracts.create` + `clients.view_list` | بحث خفيف ومحدود النتائج لاختيار زبون العقد اليدوي؛ يطبق تقاطع نطاقي الفرع والإسناد ولا يحسب إجماليات أو ينزل قائمة الزبائن. |
| **GET** | `/api/contracts/customer-context/:clientId` | `contracts.create` + `clients.view_list` + `clients.view` | يجلب حقول العقد اللازمة للزبون المختار فقط بعد إعادة فحص النطاق نفسه. |
| **GET** | `/api/contracts/:id` | `contracts.view_list` | جلب تفاصيل غنية للعقد شاملة الديون والمهام والبنود والأقساط والدفعات والزبون. |
| **POST** | `/api/contracts` | `contracts.create` | إنشاء عقد مبيعات كامل وإطلاق مهام التوصيل التلقائية وتحديث جودة بيانات العميل. |
| **PUT** | `/api/contracts/:id` | `contracts.edit` | تعديل حقول رأس العقد وتحديث عنوان التركيب والإحداثيات الجغرافية. |
| **POST** | `/api/contracts/:id/payment-entries`| `contracts.edit` | استبدال كامل للدفعات المقبوضة لهذا العقد داخل ترانزأكشن متكامل. |
| **POST** | `/api/contracts/:id/installments` | `contracts.edit` | استبدال كامل للأقساط غير المؤكدة الجدولة للبيع بالتقسيط. |
| **POST** | `/api/contracts/:id/installments/confirm`| `contracts.edit` | تأكيد الأقساط وجعلها نهائية غير قابلة للمحو العشوائي. |
| **DELETE**| `/api/contracts/:id` | `contracts.delete` | حذف العقد فيزيائياً وشطب كافة القيود التابعة والديون والأقساط ذاتياً. |
| **PUT** | `/api/contracts/:id/line-items/:itemId/installation`| `contracts.edit` | تحديث حالة تركيب البند المعين كمركب أو غير مركب (يستخدمه الفني). |

---

### 7.2 تفاصيل الطلب لإنشاء عقد (POST /api/contracts)
نموذج الطلب الضخم لإضافة صفقة شراء متكاملة متضمنة البنود والدفعات والأقساط والذمم:
```json
{
  "contractNumber": "C-2026-00054",
  "customerId": 1024,
  "customerName": "أحمد محمد علي",
  "contractDate": "2026-05-24",
  "deviceModelId": 5,
  "deviceModelName": "فلتر جولد ستار 5 مراحل",
  "serialNumber": "GS99281744",
  "maintenancePlan": "annual",
  "basePrice": 150000.00,
  "finalPrice": 135000.00,
  "paymentType": "installments",
  "downPayment": 35000.00,
  "installmentsCount": 12,
  "deliveryDate": "2026-05-25",
  "installationDate": "2026-05-28",
  "branchId": 3,
  "saleType": "direct",
  "saleSource": "مباشر",
  "saleSubtype": "definitive",
  "contractType": "sale_contract",
  "appliedDeviceDiscountId": 7,
  "closingEmployeeId": 12,
  "invoiceNotes": "التركيب مجاني بناء على عرض الصيف",
  "buyerMotherName": "فاطمة",
  "buyerNationalIdRegistry": "دمشق",
  "buyerNationalIdIssuedBy": "الميدان",
  "buyerNationalIdIssueDate": "2015-06-20",
  "buyerNationalIdBox": "542",
  "buyerBirthDate": "1990-05-15",
  "buyerGender": "Male",
  "geoSelection": {
    "neighborhoodId": 123,
    "addressText": "المزة، بناية 5، طابق 2",
    "mapPosition": [33.5138, 36.2765]
  },
  "lineItems": [
    {
      "itemType": "device",
      "sparePartId": null,
      "description": "الجهاز الرئيسي المبيع",
      "quantity": 1,
      "unitPrice": 135000.00,
      "totalPrice": 135000.00
    }
  ],
  "paymentEntries": [
    {
      "method": "cash",
      "currency": "SYP",
      "amountValue": 35000.00,
      "amountSyp": 35000.00,
      "receivedByEmployeeId": 12,
      "notes": "دفعة نقدية كجزء من الدفعة الأولى عند التعاقد"
    }
  ],
  "installments": [
    {
      "installmentNumber": 1,
      "dueDate": "2026-06-24",
      "amountSyp": 8333.00
    }
  ],
  "dues": [
    {
      "type": "installment",
      "scheduledDate": "2026-06-24",
      "adjustedDate": "2026-06-24",
      "originalAmount": 8333.00,
      "remainingBalance": 8333.00,
      "assignedTelemarketerId": 15,
      "status": "Pending",
      "escalated": false
    }
  ]
}
```

---

## 8. حالات الاختبار الشاملة (Test Cases)

### 8.1 الاختبارات الوظيفية وعقد العمل (Functional & Payment Tests)

| الرمز | سيناريو الفحص والاختبار | الطريقة والمسار | المدخلات المرسلة | السلوك المتوقع والاستجابة | ملاحظات تشغيلية |
|---|---|---|---|---|---|
| **TC-01** | إنشاء عقد بيع صحيح متكامل مع بنود وأقساط | POST `/api/contracts` | كائن عقد كامل ومطابق لـ BR-2 و BR-3. | ترميز `200` مع الكائن المنشأ وإطلاق مهمة التوصيل التلقائي. | يتم إنشاء العقد والدفعات والأقساط والديون والترقية أوتوماتيكياً. |
| **TC-02** | محاولة إنشاء عقد بدون معرف زبون `customerId` | POST `/api/contracts` | إرسال الطلب دون تحديد `customerId`. | ترميز `400` أو فشل القيود لقيم المفتاح الأجنبي. | يجب أن يتبع العقد زبوناً مسجلاً في النظام دائماً. |
| **TC-03** | إنشاء عقد بفرع تشغيلي يختلف عن فرع العميل | POST `/api/contracts` | فرع العقد `3` بينما الزبون يتبع لفرع `1`. | ترميز `200` ونجاح العملية وتوثيق كل كيان بفرعه المختار. | يعكس BR-4 استقلالية الفروع التشغيلية التامة للتحليلات. |
| **TC-04** | محاولة قراءة عقد خارج الفروع المصرحة للمستخدم | GET `/api/contracts/:id`| مستخدم من فرع `2` يطلب عقداً تابعاً لفرع `3`. | ترميز `403` "غير مسموح" لمنع تسريب الحسابات. | التحقق من صحة scope الصلاحيات وعمل الـ Middleware. |
| **TC-05** | محاولة حذف عقد نشط يملك قيوداً فرعية | DELETE `/api/contracts/:id`| معرف عقد يملك ديوناً وأقساطاً مسجلة. | ترميز `200` ونجاح الحذف الفيزيائي وشطب كافة التوابع أوتوماتيكياً. | تفرضه قيود قاعدة البيانات `ON DELETE CASCADE`. |
| **TC-06** | استبدال دفعات نقدية للعقد | POST `/:id/payment-entries`| إرسال مصفوفة دفعات جديدة بالكامل. | ترميز `200` ومحو الدفعات السابقة وإدراج الجديدة ضمن ترانزأكشن آمن. | يسمح بإجراء التسويات المالية وإعادة التوثيق. |
| **TC-07** | محاولة استبدال أقساط مؤكدة ومقروءة | POST `/:id/installments` | إرسال مصفوفة أقساط جديدة بعد استدعاء confirm. | ترميز `200` (ملاحظة: الـ API يمحو فقط الأقساط غير المؤكدة `confirmed = FALSE`). | حماية الأقساط المعتمدة من التلاعب غير المقصود. |
| **TC-08** | تأكيد وجدولة الأقساط المبرمة | POST `/:id/installments/confirm` | إرسال طلب التأكيد لمعرف العقد المحدد. | ترميز `200` وتحويل كافة الأقساط للحالة مؤكدة `confirmed = TRUE`. | نقل الأقساط لمرحلة الالتزام المالي غير القابل للفسخ. |
| **TC-09** | فتح عقد من زيارة مسندة بعد عرض مقبول | تفاصيل الزيارة → نموذج العقد | مشرفة تملك `contracts.create` والزيارة مسندة إليها | يفتح النموذج بزبون وفرع وزيارة ومهمة مثبتة، دون تحميل قائمة الزبائن العامة | اختبار إيجابي لسياق الزيارة |
| **TC-10** | حفظ عقد من الزيارة دون اختيار عرض | POST `/api/contracts` | سياق زيارة ومهمة صالحان، `sourceTaskOfferId = null` | ينجح الحفظ وتبقى حقول العرض فارغة | العرض اختياري بعد تحقق أهلية فتح المسار |
| **TC-11** | حفظ عقد مرتبط بعرض مقبول | POST `/api/contracts` | عرض مقبول غير مباع يطابق الزيارة والمهمة والزبون والفرع | ينجح الحفظ وتثبت معرفات المصدر ورقم البيعة | المسار المفضّل |
| **TC-12** | محاولة ربط عرض مرفوض أو من مهمة/زبون/فرع آخر | POST `/api/contracts` | `sourceTaskOfferId` غير مطابق | `403` أو `409` دون إنشاء أي سجل تابع | تحقق الخادم deny-by-default |
| **TC-13** | محاولة إنشاء عقد حي ثانٍ للعرض نفسه | POST `/api/contracts` | عرض مستخدم في عقد حي | `409` | حارس منع البيع المزدوج |
| **TC-14** | مشرفة غير مسندة للزيارة | تفاصيل الزيارة أو POST العقد | تملك `contracts.create` لكن ليست مسؤولة عن الزيارة | `403` ولا يكفي ظهور الزبون أو وجوده في الفرع | اختبار Subject سلبي |
| **TC-15** | عقد مهاجر بلا روابط مصدر | GET/PUT عقد تاريخي | `source_visit_id/source_open_task_id/source_task_offer_id = NULL` | يُقرأ ويُعدّل ضمن الصلاحيات المعتادة دون فرض backfill | لا تطبيق رجعي ولا روابط مخترعة |
| **TC-16** | lookup زبون العقد اليدوي | فتح النموذج والبحث | قاعدة زبائن كبيرة | بحث خادمي مؤجل ومحدود النتائج بحقوق النطاق وإسقاط أدنى للحقول؛ لا تنزيل كامل الجدول | اختبار أداء ومنع تسريب |

---

## 9. الثغرات والتضاربات المكتشفة (Gaps & Contradictions)

تم رصد عدد من العيوب المعمارية والثغرات الجسيمة التي تهدد النزاهة والأمان لكيان العقود والمالية:

### GAP-074: غياب أمني مطلق وكامل للتحقق في مسار الديون ✅ محلول
- **التضارب:** مسار الديون والذمم الحساس جداً `routes/dues.ts` يفتقر بالكامل لوجود بوابات أمان التحقق (`requireAuth`) أو التحقق من الصلاحيات (`requirePermission`).
- **الأثر التشغيلي:** يمكن لأي شخص أو جهة هجوم خارجي بدون تسجيل دخول استدعاء مسار `GET /api/dues` وقراءة كافة سجلات الديون والمبالغ والأسماء والتواريخ لزبائن الشركة، أو الأخطر تعديل الديون والمستحقات وحالات السداد عبر `PUT /api/dues/:id` عشوائي.
- **الحل المطبق:** إضافة `requireAuth` على مستوى الـ router + `requirePermission('contracts.view_list')` على `GET /` مع فلترة فرع + `requirePermission('contracts.edit')` على `PUT /:id` مع `authorize()` للتحقق من الفرع.
- **تاريخ الحل:** 2026-05-25

### GAP-075: غياب فحص الفرع في مسار `GET /api/contracts/:id` ✅ محلول
- **التضارب:** مسار `GET /api/contracts/:id` (سطر 302) لا يتحقق من أن العقد المطلوب ينتمي لفرع المستخدم المصرح له — على عكس `PUT /:id` و `DELETE /:id` اللذان يستخدمان `authorize()` صراحة.
- **الأثر التشغيلي:** مستخدم من فرع (أ) يستطيع قراءة تفاصيل عقد كامل (مع الديون والمهام والبنود والدفعات والزبون) لفرع (ب) ما دام يعرف المعرف — خرق مالي وإفصاح للبيانات الحساسة.
- **الحل المطبق:** إضافة `const access = authorize(authContext, { permission: 'contracts.view_list', branchId: rows[0].branchId })` قبل `mapContract()` في handler الـ GET /:id.
- **تاريخ الحل:** 2026-05-25

### GAP-076: غياب تاريخ انتهاء كفالة العقد لجميع العقود الحالية ✅ محلول جزئي
- **التضارب:** حقل `contract_warranty_end_date` موجود بـ DB منذ migration 156 لكن لم يكن يُملأ — لا يوجد في ContractForm حقل اختيار فترة، ولا يحسبه الـ API تلقائياً.
- **الحل المطبق (2026-05-26):** إضافة dropdown "فترة كفالة العقد" في ContractForm، والـ API يحسب التاريخ تلقائياً: `contract_warranty_end_date = contract_date + warrantyMonths`.
- **المتبقي:** العقود القديمة (قبل 2026-05-26) تبقى بـ `contract_warranty_end_date = NULL` — لا backfill ممكن لأننا لا نعرف الفترة المتفق عليها.

### GAP-077: بنية `golden_warranty_periods` نصية غير قابلة للحساب ✅ محلول
- **التضارب:** `device_models.golden_warranty_periods` كان يخزن نصاً حراً `["12 شهرًا"]` لا يمكن جمعه رياضياً على تاريخ لحساب `golden_warranty_end_date`.
- **الحل المطبق (2026-05-26):** migration 186 حوّل البنية إلى `[{"months": 12, "label": "12 شهرًا"}]`، وتحديث النوع في `shared/types.ts`، وتحديث UI في `DeviceManagement.tsx`.

### GAP-079: استئصال حقول دورة الصيانة Legacy ⏳ مرحلي

حقلان لم يعد لهما دور وظيفي بعد تطبيق نظام `warranty_periods`:

| الحقل | الجدول | الحالة |
|---|---|---|
| `maintenance_interval` | `device_models` | DB موجود، UI محذوف، API يقبله لكن لا يُعرضه |
| `maintenance_plan` | `contracts` | DB موجود، تستخدمه `field_visits` للجدولة |

**خطة الاستئصال (3 مراحل):**

**المرحلة 1 — فصل قراءة `maintenance_plan` عن الزيارات الميدانية (شرط مسبق):**
- تحديد كل الأكواد التي تقرأ `maintenance_plan` لجدولة المواعيد (`fieldVisits.ts`, `customerCalls.ts`).
- استبدال المصدر بـ `warranty_visits` + `warranty_months` المحسوبَين: `interval_days = floor((warranty_months * 30) / warranty_visits)`.
- توفير fallback للعقود القديمة (حيث `warranty_visits IS NULL`): إبقاء `maintenance_plan` كمصدر احتياطي مؤقت.

**المرحلة 2 — حذف `maintenance_interval` من `device_models`:**
- متطلب: التأكد من عدم وجود قراءة نشطة له في الـ API أو الـ frontend بعد المرحلة 1.
- migration: `ALTER TABLE device_models DROP COLUMN maintenance_interval;`
- تنظيف: حذف `maintenanceInterval` من `normalizeDevicePayload` وكل الـ queries.

**المرحلة 3 — حذف `maintenance_plan` من `contracts`:**
- متطلب: اكتمال المرحلة 1 + التأكد من backfill `warranty_visits` على جميع العقود الحية.
- migration: `ALTER TABLE contracts DROP COLUMN maintenance_plan;`
- تنظيف: حذف من `contractSelect`, `INSERT`, `ContractForm.tsx`.

**تحذير:** لا تحذف `maintenance_plan` قبل أن تكون جميع العقود النشطة لديها `warranty_visits` مُعبأة — وإلا يفقد نظام جدولة الزيارات مرجعه.

### GAP-094: غياب واجهة تفعيل الكفالة الذهبية من مهمة التسليم ✅ محلول
> كانت تحمل الرقم GAP-078، وهو رقم مستخدم في [`GAPS-TRACKER.md`](../trackers/GAPS-TRACKER.md) لمراقبة الجداول القديمة؛ أُعيد ترقيمها في 2026-11-20 لإزالة التعارض.
- **الحل المطبق:** حُلّت بطريقة مختلفة عن التوصية الأصلية: [DEC-CT-17](../contracts/08-resolved-decisions.md) جعل التفعيل نتيجة لمهمة «عرض كفالة ذهبية» بتاريخ الوصل، تنشئ سطراً `golden` في `device_warranties`، ونُفّذ ذلك في CT-IMPL-017 (هجرتا 307 و308، و`GoldenWarrantyOfferModal`). `golden_warranty_end_date` على الجهاز صار مشتقاً.
- **التضارب (الأصلي):** الكفالة الذهبية يجب أن تُفعَّل عند اكتمال مهمة "تسليم كفالة ذهبية"، لكن لا يوجد UI لاختيار الفترة من `golden_warranty_periods` ولا API يكتب `is_golden_warranty + golden_warranty_end_date` على العقد.
- **الأثر التشغيلي:** `is_golden_warranty` يبقى `FALSE` و`golden_warranty_end_date = NULL` لجميع العقود حتى بعد تسليم الكفالة فعلياً — نظام الكفالة الذهبية غير فعّال كلياً.
- **التوصية:** تحديد صفحة نتيجة مهمة التسليم الذهبي وإضافة dropdown + API endpoint لكتابة الكفالة على العقد.
- **الملف المتوقع:** صفحة نتائج الزيارة الميدانية + `fieldVisits.ts` أو `openTasks.ts`.

### GAP-080: تضارب فضاء معرّف «منشئ البيعة» (employees.id ↔ hr_users.id) ✅ محلول
- **التضارب:** عمود `contracts.sale_owner_id` مرتبط FK بـ`hr_users(id)`، وفحص الإعفاء الذاتي في `canAssignSaleOwner` يقارن بـ`req.user.id` (= `hr_users.id`). لكن منسدل «موظف نسبة البيعة» في `ContractForm` كان يُملأ من `api.employees.list()` ويرسل `employees.id` — فضاء معرّفات مختلف.
- **الأثر التشغيلي:** (1) نسبة البيعة لشخص **خاطئ** صامتاً (employees.id يصادف hr_user آخر)، أو (2) **انتهاك FK** عند موظف بلا حساب مقابل → فشل الحفظ، و(3) كسر الإعفاء الذاتي فيُطلب `assign_sale_owner` حتى لاختيار الذات — ومن ثَمّ **تعذّر التسكير عند اختيار أي موظف مختلف عن المُدخِل** (مؤكَّد بالاختبار).
- **الحل المطبق (2026-06-17):** إضافة `hrUserId` (الحساب المرتبط) لحمولة الموظفين في `employeeRepository.ts`؛ المنسدل في `ContractForm` صار يرسل `hrUserId` ويستثني من بلا حساب، والمطابقة بالاختيار صارت بـ`hrUserId`. كما أُضيف عرض «🏷️ صاحب البيعة» بجانب «👤 منشئ العقد» في `ContractDetail` (الحقل كان مفقوداً).
- **الملفات:** `employeeRepository.ts` (EMPLOYEE_SELECT_COLS)، `ContractForm.tsx`، `contracts.ts` (contractSelect: `saleOwnerName`)، `ContractDetail.tsx`.

### GAP-081: تجاوز قدرة التسكير عبر `contracts.edit` ✅ محلول
- **التضارب:** `deriveContractStatus(status, closingEmployeeId)` كان يعيد `'active'` بمجرد وجود `closingEmployeeId`، ومعالجا `POST /` و`PUT /:id` (المحكومان بـ`contracts.create`/`contracts.edit`) يكتبان هذه الحالة. أي أن **التسكير (التفعيل) — أخطر فعل — كان منجَزاً عبر `edit` وحدها**، متجاوزاً قدرة `contracts.close`/`approve` وإعادة تحقّق `collectApprovalIssues` والقفل التشاؤمي في مسار `/approve`.
- **الأثر التشغيلي:** صاحب `contracts.edit` فقط (مثل المشرف) يستطيع تفعيل عقد بحقن `closingEmployeeId` — كسر الفصل المقصود لقدرة التسكير، وتفعيل بلا توليد رقم عقد ولا تحقّق اكتمال.
- **الحل المطبق (2026-06-17؛ عُزل كخدمة قابلة للاختبار في 2026-07-27):** `deriveContractWriteStatus` لا يُنتج `'active'` إطلاقاً في `create/edit` (يبقى `draft` ما لم تكن حالة منتهية صريحة)؛ التفعيل صار **حصراً** عبر `POST /:id/approve`. المُسكِّر المُقترَح يبقى مخزَّناً دون تغيير الحالة. تحقّق ذاتي: الدالة مستعمَلة فقط في POST/PUT، والكتابة الصريحة الوحيدة لـ`status='active'` في `/approve`.
- **الملف:** `contractLifecycle.ts` (`deriveContractWriteStatus`) و`contracts.ts`.

### GAP-082: البيع المزدوج — قراءة العرض المُباع ناقصة + غياب حارس تفرّد ✅ محلول
- **التضارب:** فلتر أهلية العرض في `ContractForm` (`isAcceptedUnlinkedOffer = accepted && contractId == null`) يعتمد على `contractId`، لكن `openTasks.get` كان يحسبه فقط عبر `source_task_offer_id = otpo.id` — **يُسقط تطابق `sale_reference_number`** الذي يستعمله المنطق المرجعي `customerPreOffers.ts`. كما أن `POST /contracts` لا يملك أي حارس تفرّد على الخادم.
- **الأثر التشغيلي:** عرض «تم بيعه» (مرتبط بعقد عبر رقم البيعة لا عبر معرّف العرض المباشر) يعود بـ`contractId = null` → يجتاز الفلتر → **يُحوَّل إلى عقد ثانٍ على نفس البيعة** (خلل سلامة مالية).
- **الحل المطبق (2026-06-17):** (1) **حارس خادم** داخل معاملة `POST /contracts` يرفض بـ409 إن وُجد عقد حيّ (غير `discarded`/`cancelled`) بنفس `source_task_offer_id` **أو** `sale_reference_number`؛ (2) إصلاح حساب `contractId` في `openTasks.get` ليطابق المنطق المتين (المعرّف المباشر **أو** تطابق رقم البيعة، مع استثناء العقود الملغاة لتحرير إعادة البيع). ملاحظة: رقم البيعة يُولَّد عند **قبول** العرض لا عند بيعه، لذا المعيار هو الارتباط بعقد حيّ لا مجرد وجود رقم بيعة. تحقّق ذاتي بمحاكاة CTE (حجب بالمعرّف، حجب برقم البيعة، تحرير عند الإلغاء، سماح لأول بيع).
- **الملفات:** `contracts.ts` (حارس الإنشاء)، `openTasks.ts` (استعلام `contractId`).

### GAP-083: نموذج نسبة البيعة خاطئ — FK إلى `hr_users` بدل `employees` ✅ محلول (يلغي GAP-080)
- **التضارب الجذري:** `sale_owner_id` كان FK إلى `hr_users(id)`، بينما نسبة البيعة **سمة موظف** (مُحصِّل البيعة) قد يكون بلا حساب نظام — في dev: **5 من 10 موظفين نشطين بلا `hr_user`**. فالنسبة لهؤلاء **مستحيلة**. وعلاج GAP-080 (فلترة المنسدل على من يملك حساباً + إرسال `hrUserId`) عالج الاتجاه الخاطئ — أخفى الموظفين بلا حساب بدل تصحيح النموذج.
- **الأثر المثبت:** التعبئة التلقائية تأخذ `teamSnapshot.supervisor.id` (= `employees.id`) وتكتبه في عمود يشير لـ`hr_users` → نسبة لشخص خاطئ بصمت (تحقّق: عقود 12/13/14 كانت تشير لأشخاص غير المقصودين).
- **الحل المطبق (2026-06-17، هجرة 298):** إعادة توجيه FK إلى `employees(id) ON DELETE SET NULL` مع نقل البيانات (`hr_users.employee_id`)؛ المنسدل صار يعرض **كل الموظفين النشطين** بالقيمة `employees.id`؛ التعبئة التلقائية (employee id) صحيحة الآن مباشرة (يزول خطأ فضاء المعرّفات)؛ الاختصار في `canAssignSaleOwner` يقارن بـ`req.user.employeeId`؛ اسم صاحب البيعة من `employees`. **التسكير يبقى على `hr_users`** (فعل محكوم بصلاحية = مستخدم فعلي).
- **الملفات:** هجرة 298، `contracts.ts`، `ContractForm.tsx`، `types.ts`.

### GAP-084: قائمة موظفي التسكير مربوطة بمفتاح ميت `sales.can_close` ✅ محلول
- **التضارب:** `GET /employees/closers` يفلتر على `p.key = 'sales.can_close'` (مفتاح من هجرة 001 غير ممنوح لأي دور)، بينما القدرة الفعلية هي `contracts.close` → **القائمة فارغة للجميع** بمن فيهم السوبر أدمن (استعلام بيانات لا يتجاوزه علم `is_super_admin`).
- **الحل المطبق (2026-06-17):** إعادة توجيه الاستعلام إلى `contracts.close`؛ وحذف `sales.can_close` الميت في هجرة 299. مثال حيّ لبند التحصين **SH-2** (اختبار تعاقد المفاتيح).
- **الملف:** `employees.ts` (`/closers`).

### GAP-085: ازدواج `contracts.approve` و`contracts.close` ✅ محلول
- **التضارب:** مسارا `/approve` و`/reject` يقبلان `close` **أو** `approve` (OR) — بوابة واحدة بمفتاحين، التباس تصميمي؛ `approve` ممنوح لمدير الفرع فقط والبقية على `close`.
- **الحل المطبق (2026-06-17، هجرة 299):** توحيد على `contracts.close` كبوابة وحيدة؛ حذف `contracts.approve` (CASCADE يزيل منحه)؛ المسارات و`ContractDetail.canApproveDraft` و`employees/closers` كلها على `close`.
- **الملفات:** هجرة 299، `contracts.ts`، `ContractDetail.tsx`.

### GAP-086: مسح بنود العقد المستعادة عند فتح التعديل ✅ محلول
- **التضارب:** مؤثّر مزامنة بند الجهاز في `ContractForm` ينفّذ `setLineItems([])` عند `!selectedDevice`. في وضع التعديل، إن لم يكن موديل جهاز العقد ضمن **بحث الأجهزة المتاح لنطاق المستخدم** (مثل مدير الشركة المقيّد)، يصبح `selectedDevice = null` → **تُمسح البنود المستعادة** → الإجمالي = 0 بينما الأقساط محمّلة → فشل تحقّق «مجموع الأقساط لا يساوي الإجمالي».
- **الحل المطبق (2026-06-17):** حارس «تسليح» للمؤثّر (بنمط حارس الكفالة): في التعديل لا يلمس البنود حتى تستقر توقيعة (الجهاز|الخصم) المستعادة، ثم يتفعّل لتغييرات المستخدم فقط.
- **الملف:** `ContractForm.tsx`.

### GAP-087: العامل GLOBAL غير قادر على العمل عبر الفروع من الواجهة ✅ محلول
- **التضارب:** منحة GLOBAL لا تُمرَّر ترويسة `X-Branch-Id` لغير السوبر أدمن (`getBranchContextHeader` محصور به في `api.ts`/`authFetch.ts`)، والمبدّل الجانبي مخفيّ للعامل GLOBAL بالتصميم → مدير الشركة لا يملك أي وسيلة لاختيار فرع، فالإنشاء يقع في فرعه الأساسي صامتاً. مثال حيّ لبندَي التحصين **SH-3/SH-4**.
- **الحل المطبق (2026-06-17):** (1) إزالة حصر السوبر-أدمن من ترويسة سياق الفرع (الخادم يبقى الحارس عبر `allowedBranchIds`)؛ (2) فلتر إدارة داخل صفحة العقود للعامل GLOBAL؛ (3) **حارس صريح:** تعطيل «عقد جديد» وحجب شاشة النموذج عند «كل الفروع» — لا سقوط صامت للفرع الأساسي (تماثلاً مع `resolveTargetBranchId` للسوبر أدمن).
- **الملفات:** `api.ts`، `authFetch.ts`، `ContractList.tsx`، `ContractForm.tsx`.

### GAP-088: عرض جهاز المسودة كجهاز مركب وغياب حارس نزاهة DB ✅ محلول
- **التضارب:** تفاصيل العقد كانت تعرض القيم المدمجة من `draft_device_payload` تحت عنوان وحالة الجهاز الفعلي، بينما كانت الواجهة ترسل `status='active'` عند اختيار موظف تسكير وتعتمد على الخادم وحده لإعادتها إلى `draft`. لم يوجد حارس داخل PostgreSQL يمنع كاتباً قديماً أو مباشراً من إنشاء `installed_devices` عقدي لمسودة.
- **الحل المطبق (2026-07-27):** حفظ `ContractForm` صار يرسل `draft` دائماً، واستجابة العقد تميز `deviceRecordState` و`hasInstalledDevice`، وتفاصيل المسودة تسمي البيانات صراحةً «بيانات الجهاز المخطط». أضيفت هجرة `390_draft_contract_device_integrity.sql` لمنع إنشاء جهاز `company_contract` إلا عندما يكون العقد `active`، ومنع إعادة عقد ذي جهاز فعلي إلى `draft`.
- **الملفات:** `ContractForm.tsx`، `ContractDetail.tsx`، `contracts.ts`، `contractLifecycle.ts`، وهجرة 390.

### GAP-089: إنشاء العقد من الزيارة وربط العرض الاختياري ⏳ قيد التنفيذ
- **التضارب:** نموذج العقد يعتمد على قائمة الزبائن العامة؛ لذلك قد تُحجب مشرفة مسندة لزيارة زبون OP/FOP عن العملية، كما أن تحميل القائمة الكاملة يبطئ فتح النموذج. ربط العرض الحالي لا يملك عقد تحقق كاملاً للسياق، ولا تستعمل واجهة الزيارة مساراً ثابتاً للزبون.
- **العقد المعتمد:** بعد نتيجة `device_demo` ذات عرض مقبول يظهر فعل إضافة العقد للمشرفة المسؤولة صاحبة `contracts.create`. يثبت سياق الزيارة والزبون والمهمة؛ ويكون اختيار عرض مقبول غير مباع اختيارياً. لكل عرض عقد حي واحد كحد أقصى.
- **حماية التاريخ:** العقود المهاجرة أو المحقونة مباشرة ذات الروابط الناقصة تبقى صالحة، ولا تخضع لـbackfill تخميني أو رفض رجعي.
- **الأداء:** الإنشاء اليدوي يستخدم lookup زبائن خادمياً مؤجلاً ومحدود النتائج وإسقاطاً أدنى؛ مسار الزيارة يجلب زبوناً مفرداً ولا يستدعي القائمة.
- **النطاق المتوقع:** policy/service مشترك للتحقق، عقد API سياقي، واجهة تفاصيل الزيارة، نموذج العقد، قيود/فهارس لازمة بعد تدقيق DB، واختبارات TC-09..TC-16.
- **المنجز في الخطوة 1 (2026-09-09):** policy مركزية + خدمة سياق + `GET /api/contracts/creation-context/visit/:visitId` للقراءة فقط، مع اختبارات الإسناد والفرع والأهلية والتعدد والعروض المباعة. لم تُوصل الواجهة ولم يتغير `POST /api/contracts` بعد.
- **المنجز في الخطوة 2 (2026-09-09):** رُبط `POST /api/contracts` بالسياق عند إرسال `sourceVisitId`. الخادم يرفض اختلاف الزبون/الفرع/المهمة/صاحب البيعة، ويثبت `source_visit_id`، ويأخذ `source_task_offer_id` ورقم البيعة من العرض المؤهل عند اختياره. عدم اختيار العرض يحفظ الرابطين فارغين.
- **المنجز في الخطوة 3 (2026-09-09):** ثُبّتت روابط المصدر بعد إنشاء المسودة؛ فلا يستطيع `PUT /api/contracts/:id` إضافة/حذف/تبديل الزيارة أو المهمة أو العرض أو رقم البيعة، وتُثبّت هوية الزبون وصاحب البيعة للعقد الناتج عن زيارة. العقود اليدوية/المهاجرة ذات الروابط الناقصة لا يُفترض لها مصدر ولا تُجبر على backfill. أضيفت الهجرة `457_contract_live_source_uniqueness.sql` بقيدين فريدين جزئيين يمنعان أكثر من عقد حي لنفس العرض أو رقم البيعة، مع تحويل تعارض التزامن إلى 409. الواجهة والـlookup السريع والتحقق المرجعي العام عند إرسال عرض بلا `sourceVisitId` ما زالت ضمن العمل اللاحق.
- **المنجز في الخطوة 4 (2026-09-09):** أصبحت تفاصيل الزيارة تستدعي سياق الإنشاء الخادمي وتعرض زر «إنشاء عقد للزبون» داخل مهمة العرض المؤهلة فقط. يفتح الزر `ContractForm` مع `visitId`؛ فيُجلب زبون مفرد بدل قائمة الزبائن، وتُثبّت هوية الزبون والمهمة وصاحب البيعة، وتُعرض العروض المقبولة غير المستخدمة مع خيار صريح للمتابعة دون ربط عرض. كتالوج الجهاز والعنوان والموظفين يُطلب بحسب فرع الزيارة.
- **المنجز في الخطوة 5 (2026-09-10):** أزيل تحميل قائمة الزبائن من فتح نموذج العقد اليدوي. يبدأ البحث بعد حرفين و300ms مع إلغاء الطلب القديم، ويعيد 20 نتيجة خفيفة مع مؤشر وجود المزيد. اختيار الزبون يجلب سياقه المفرد بعد `clients.view`، و`POST /api/contracts` يعيد تطبيق `contracts.create` و`clients.view_list` و`clients.view` مع تقاطع الفرع/الإسناد ويثبت الاسم من قاعدة البيانات. بقي التحقق المرجعي العام عند إرسال عرض بلا سياق زيارة.
- **تصحيح الخطوة 4 (2026-09-10):** إذا احتوت المهمة عرضاً مقبولاً واحداً فقط وكان غير مرتبط بعقد، يطبقه النموذج تلقائياً لتعبئة الموديل والسعر وطريقة الدفع والدفعات/الأقساط، وتبقى القيم قابلة للتعديل. إذا تعددت العروض المقبولة فلا اختيار تلقائي، ويجب على المشرفة تحديد العرض المقصود أو المتابعة صراحةً دون ربط عرض.

### GAP-090: تشغيل الجهاز يعيد العقد إلى «فعّال» ✅ محلول
- **التضارب:** إكمال مهمة `device_activation` كان يكتب `contracts.status='active'` دون فحص الحالة (`openTasks.ts`، و`visitTaskResultReflection.ts` باستثناء الملغى/المرفوض). عقد الكاش المدفوع كاملاً يصبح `completed` عند الاعتماد ثم يعود `active` عند التشغيل، ويمكن إحياء عقد ملغى.
- **الحل (2026-11-17، DEC-CT-19):** حُذفت كتابة حالة العقد من المسارين؛ وتحديث حالة الجهاز من المهمة لا يمس جهازاً `contract_cancelled` أو `retrieved`.

### GAP-091: الإلغاء يترك مهام التركيب والتشغيل مفتوحة ✅ محلول
- **التضارب:** `POST /:id/cancel` كان يلغي مهام التوصيل والتحصيل فقط؛ مهمة تركيب أو تشغيل تكتمل بعد الإلغاء تعيد الجهاز إلى المسار.
- **الحل (2026-11-17):** الإلغاء يوقف التوصيل والتركيب والتشغيل المرتبطة بالعقد أو بجهازه.

### GAP-092: أقساط العقد الملغى والمسودة تُعامَل كذمم ✅ محلول
- **التضارب:** بعد الإلغاء تبقى أرصدة الأقساط في الجدول (المال يُبطَل في `financial_movements` فقط)، فكانت تظهر في `GET /api/dues` وفي قائمة إنشاء مهام التحصيل، ويمكن فتح مهمة تحصيل عليها أو على قسط غير مؤكد في مسودة. على القاعدة المحلية: 16 قسطاً ملغى بـ 25,130,000 ل.س و9 أقساط مسودات.
- **الحل (2026-11-17، DEC-CT-19):** القسط القابل للتحصيل = جدول مؤكَّد + عقد `active`، في `loadCollectableInstallment` وقائمة الذمم وقائمة الأقساط المتاحة للتحصيل.

### GAP-093: الكفالة تُحفظ «بدون كفالة» افتراضياً ✅ محلول
- **التضارب:** خانة «فترة كفالة العقد» تبدأ على «بدون كفالة» ولا تُلزم بالاختيار، و«بدون كفالة» و«لم يُختر» يُحفظان بالقيمة نفسها. 4 من آخر 6 عقود حُفظت بلا كفالة رغم أن أجهزتها معرّف لها كفالة.
- **الحل (2026-11-18، DEC-CT-23):** لا اختيار افتراضي؛ `null`/`0`/`>0` محفوظة بتمييز؛ الاعتماد يُرفض قبل الاختيار؛ النسخة القانونية تطبع «لا يتضمن هذا العقد كفالة» عند «بدون كفالة».

### ⚠️ 9.2 الثغرة الثانية: تعارض حالة الأحرف لحالات السداد بين جدول الأقساط والديون (Casing Mismatch in Payments Statuses)
- **التضارب:** يفرض جدول الأقساط `contract_installments` قيد تحقق بحروف صغيرة كلياً:
  `CHECK (status IN ('pending', 'paid', 'partial', 'overdue'))`.
  بينما يفرض جدول الديون والمتابعات `dues` قيد تحقق بحروف كابيتال:
  `CHECK (status IN ('Pending', 'Partial', 'Paid', 'Overdue'))`.
- **الأثر التشغيلي:** وقوع أخطاء برمجية خفية عند المطورين عند الفلترة أو التحديث التلقائي للمبالغ (مثل محاولة كتابة `Paid` في الأقساط أو `paid` في الديون مما يؤدي لفشل القيد التشغيلي وإرجاع أخطاء `500` غامضة للمستخدمين).
- **التوصية:** توحيد حالة الأحرف لكافة الجداول الفرعية (إما صغيرة كلياً أو كابيتال) لضمان اتساق قواعد المقارنة البرمجية.

### ⚠️ 9.3 الثغرة الثالثة: افتقار الكيان الأساسي المالي لنظام الحذف الناعم (Core Financial Entity Lacks Soft-Delete)
- **التضارب:** يعتبر العقد الكيان التشغيلي والمالي الأهم، إلا أنه لا يملك نظام حذف ناعم (Soft-Delete) كبقية الكيانات ولا يحتوي على الحقل `deleted_at`. مسار الحذف المطبق هو حذف فيزيائي حاد (`DELETE FROM contracts WHERE id = $1`).
- **الأثر التشغيلي:** في حال قيام مستخدم مصرح بحذف العقد، يتم شطب وحذف كامل سجل المقبوضات المالية والدفعات والديون والأقساط أوتوماتيكياً وقسرياً (بسبب `ON DELETE CASCADE`). يؤدي هذا لتدمير كامل البيانات المحاسبية والتاريخية وضياع السجلات المالية دون أي أثر للتدقيق الجنائي (Audit Trail).
- **التوصية:** تحويل حذف العقود لحذف ناعم حصرياً عبر التحديث وإخفاء البيانات مع الحفاظ على القيود والأرقام.

### ⚠️ 9.4 الثغرة الرابعة: غياب التحقق من مطابقة المبالغ المدفوعة لقيم الصفقة (Missing Prices vs Sum of Payments Validation)
- **التضارب:** عند استلام نموذج إنشاء العقد، لا يتحقق الـ API برمجياً من مطابقة مبالغ مصفوفة الدفعات المستلمة `paymentEntries` لقيمة الدفعة الأولى `downPayment` صراحة، ولا يتحقق من مطابقة مجموع قيم الأقساط لصافي المتبقي من العقد.
- **الأثر التشغيلي:** إمكانية إدخال بيانات مشوهة ومغلوطة محاسبياً من الواجهات (مثل تسجيل دفعة أولى بقيمة 50 ألف ومصفوفة دفعات نقدية بقيمة 10 آلاف فقط) ويقوم النظام بقبولها وحفظها دون أي اعتراض فني، مما يسبب عدم توازن الصناديق والتقارير المالية.
- **التوصية:** تطبيق ونمذجة فحص رياضي ومطابقة تامة للمبالغ في الـ Validation الخلفي قبل إجراء الحفظ والـ COMMIT.

### ⚠️ 9.5 الثغرة الخامسة: تداخل تصنيف طريقة الدفع والعملات المقبوضة (Ambiguous Payments Method Casing)
- **التضارب:** في جدول الدفعات `contract_payment_entries` تبرز قيمة وسيلة السداد `usd_cash` كطريقة دفع مستقلة جنباً إلى جنب مع حقل العملة `currency = 'SYP'`.
- **الأثر التشغيلي:** حدوث فوضى وتداخل في المعنى المحاسبي لتقارير الصناديق (بين من يعتبر وسيلة السداد تشير للعملة الأجنبية وبين من يفترضها وسيلة دفع عادية، وتضاربها في حال اختيار وسيلة `usd_cash` مع عملة `SYP` بالخطأ).
- **التوصية:** فصل العملة تماماً لتقتصر على حقل `currency` وجعل طريقة الدفع تحدد وسيلة النقل المالي فقط (`cash`, `bank`, `wallet`).

---

## 10. الخطة المعمارية: فصل الجهاز عن العقد (Device Separation Roadmap)

> **التوثيق التفصيلي:** [domains/installed-devices.md](installed-devices.md) — دستور كيان `installed_devices` المستقل مع توثيق Phase 3 و Phase 6 كاملاً.

### الإشكالية الجوهرية
يحمل جدول `contracts` مسؤوليتين متعارضتين يجب فصلهما:
1. **الصفقة المالية والقانونية** — العقد الحقيقي (يبقى في `contracts`).
2. **تتبع الجهاز المادي** — دورة حياة الجهاز في منزل الزبون (ينتقل إلى `installed_devices`).

### مسار الهجرة (مراحل مرتبة)

| المرحلة | العمل | الحالة |
|---------|-------|--------|
| **0** | إصلاح `golden_warranty_periods` بنية JSONB | ✅ مكتمل (migration 186) |
| **0** | إضافة `contract_warranty_end_date` لـ ContractForm + API | ✅ مكتمل (2026-05-26) |
| **1 — تفعيل الكفالة الذهبية** | تفعيل الكفالة الذهبية (GAP-094) | ✅ مكتمل عبر DEC-CT-17 / CT-IMPL-017 |
| **2A — إنشاء `installed_devices`** | إنشاء الجدول + backfill 10 عقود + trigger INSERT | ✅ مكتمل (migrations 190–191, 2026-05-26) |
| **2B — تحويل القراءات** | تحويل كل قراءات API للحقول الفيزيائية إلى `installed_devices` عبر LEFT JOIN | ✅ مكتمل (migration 192 + كود, 2026-05-26) |
| **2C — تنظيف الكتابات** | توجيه كتابات الحقول الفيزيائية مباشرةً إلى `installed_devices` + حذف trigger المزامنة | ✅ مكتمل (migration 193, 2026-05-26) |
| **3 — ربط المهام بالجهاز** | إضافة `open_tasks.device_id` + backfill + تحديث openTasks.ts | ✅ مكتمل (migration 194, 2026-05-26) |
| **4 — device_warranties** | إنشاء `device_warranties` + نقل بيانات الكفالة من installed_devices | ⏳ مخطط |
| **5 — device_installed_parts** | إنشاء `device_installed_parts` + ربط `emergency_result_parts` | ⏳ مخطط |
| **6 — حذف الحقول Legacy** | DROP 13 حقلاً فيزيائياً من `contracts` | ✅ مكتمل (migration 195, 2026-05-26) |

### الحقول المنتقلة من `contracts` → `installed_devices`

| الحقل | انتقل إلى | حالة الانتقال |
|-------|-----------|---------------|
| `serial_number` | `installed_devices.serial_number` | ✅ قراءة + كتابة |
| `device_status` | `installed_devices.status` | ✅ قراءة + كتابة |
| `delivery_date` | `installed_devices.delivery_date` | ✅ قراءة + كتابة |
| `installation_date` | `installed_devices.installation_date` | ✅ قراءة + كتابة |
| `installation_geo_unit_id` | `installed_devices.installation_geo_unit_id` | ✅ قراءة + كتابة |
| `installation_address_text` | `installed_devices.installation_address_text` | ✅ قراءة + كتابة |
| `installation_lat/lng` | `installed_devices.installation_lat/lng` | ✅ قراءة + كتابة |
| `is_golden_warranty` | `installed_devices.is_golden_warranty` | ✅ قراءة + كتابة |
| `golden_warranty_end_date` | `installed_devices.golden_warranty_end_date` | ✅ قراءة + كتابة |
| `contract_warranty_end_date` | `installed_devices.contract_warranty_end_date` | ✅ قراءة + كتابة |
| `warranty_months` | `installed_devices.warranty_months` | ✅ قراءة + كتابة |
| `warranty_visits` | `installed_devices.warranty_visits` | ✅ قراءة + كتابة |
| `maintenance_plan` | — *(يُحذف مع GAP-079 Phase 3)* | 🕐 legacy — fallback فقط |

> **ملاحظة:** الأعمدة لا تزال موجودة فيزيائياً في جدول `contracts` حتى Phase 6. الكتابة إليها توقفت في Phase 2C.

---

## 11. تاريخ التغييرات الهيكلية (Schema Changelog)

يوثق الجدول التالي تتابع نمو وتطور كيان العقود والديون والأقساط عبر هجرات قواعد البيانات المتتالية:

| تاريخ الهجرة | ملف الهجرة (Migration File) | طبيعة التعديل وهدف التأثير الفني والتشغيلي على الجدول |
|---|---|---|
| **2026-04** | `001_core_tables.sql` | التأسيس الهيكلي الأولي وإنشاء الجداول الرئيسية `contracts` و `dues` بحقول المبيعات القياسية ومحددات الحالات العامة. |
| **2026-04** | `014_branch_id_domain_tables.sql` | ربط العقود بالفرع التشغيلي المنشئ `branch_id` وتطبيق فهرسة الفروع لتحسين الأداء وتسريع الفلترة. |
| **2026-04** | `026_contracts_tasks_permissions_seeding.sql`| بذر صلاحية الإنشاء الأساسية `contracts.create` في لوحة الإدارة العامة وضبط الأدوار كـ `BRANCH`. |
| **2026-04** | `027_contracts_tasks_departments_permissions.sql`| بذر صلاحيات عرض وتعديل وحذف العقود يدوياً ونقلها من الفحص البرمجي القديم لمنظومة التحقق الموحدة. |
| **2026-04** | `054_permissions_allowed_scopes.sql` | حصر وتقييد النطاقات المسموحة للعقود بـ `GLOBAL` و `BRANCH` فقط واستبعاد نطاق الوصول المخصص `ASSIGNED` بالداتابيز. |
| **2026-05** | `101_contracts_installation_address.sql`| إضافة حقول عنوان التركيب الجغرافي المستقل الفني للعقد لتسهيل تحديد مواقع أجهزة الفلاتر ميدانياً. |
| **2026-05** | `115_contracts_sale_type.sql` | إدخال حقل تصنيف نوع المبيعات `sale_type` مع قيد فحص أولي للقيم المقبولة. |
| **2026-05** | `126_contract_enhancements.sql` | تدشين جدول البنود التفصيلية `contract_line_items` وتعديل قيد حالات العقد والبيع ومصادر السداد. |
| **2026-05** | `127_contract_payments.sql` | الانتقال المعماري للنظام المالي المتقدم: إنشاء جداول الدفعات `payment_entries` وجدولة الأقساط `contract_installments`. |
| **2026-05** | `130_applied_device_discount_id.sql`| ربط العقد بالخصومات الفردية المطبقة عبر حقل المعرف النشط `applied_device_discount_id`. |
| **2026-05** | `132_contract_legal_snapshot.sql` | استكمال الأرشيف القانوني بلقطة تفاصيل المشتري وقت كتابة العقد: اسم الأم، القيد، والمربع والبطاقة. |
| **2026-05** | `133_contract_buyer_birth_gender.sql` | إضافة تاريخ الميلاد والجنس الفردي للمشتري لتوثيق الصفقة قانونياً. |
| **2026-05** | `138_task_offer_contract_link.sql` | ربط العقد بعروض الزيارة التشغيلية `source_task_offer_id` ومهمة المبيعات وتوثيق رقم إسناد المبيعة الموحد. |
| **2026-05** | `139_contract_type_and_sale_source.sql`| إدراج عمود نوع العقد `contract_type` (بيع وصيانة) وتخفيف قيد وسائل السداد وفتح الباب للقوائم الديناميكية. |
| **2026-05** | `140_contract_no_closing_reason.sql`| إضافة حقل تبرير أسباب عدم إغلاق الصفقة يدوياً عبر إلحاقه بالقوائم العامة للنظام. |
| **2026-05** | `141_contract_sale_subtype.sql` | إدراج حقل النوع الفرعي للعقد `sale_subtype` (نهائي، مؤقت، هبة ومجاني). |
| **2026-05** | `142_contract_device_tracking.sql` | تدشين نظام التتبع والLifecycle المادي للجهاز المركب عبر حقل الحالة `device_status` وراية تركيب بنود القطع. |
| **2026-05** | `155_visit_tasks_contract_id.sql` | ربط زيارات ومهام الصيانة الميدانية يدوياً وأرشفة لقطة العقد وقت التنفيذ. |
| **2026-05** | `156_purchase_history_fields.sql` | إضافة الكفالة الذهبية والقياسية الإضافية وتواريخ انتهاء الصيانة المجانية للزبائن. |
| **2026-05** | `167_snapshot_backfill.sql` | ترحيل وتعبئة لقطات العقود والذمم والمشتريات لضمان سلامة السجل التاريخي وقراءته ميدانياً. |
| **2026-05-25** | *(كود فقط — لا هجرة)* | **GAP-074:** إضافة `requireAuth` + `requirePermission` لـ `dues.ts` مع فلترة الفرع — حل ثغرة Auth كاملة. **GAP-075:** إضافة `authorize()` branch check على `GET /api/contracts/:id`. |
| **2026-05-26** | `182_contract_number_autogen.sql` | إنشاء sequence + BEFORE INSERT trigger لتوليد `contract_number` تلقائياً بصيغة `C-YYYY-NNNNN`، وbackfill للعقود الموجودة. |
| **2026-05-26** | `183_contracts_add_code.sql` | إضافة حقل `code VARCHAR(100)` لتخزين الرمز التشغيلي للعقد. |
| **2026-05-26** | `184_contracts_created_by.sql` | إضافة `created_by INTEGER FK → hr_users` لتتبع منشئ العقد — يُملأ تلقائياً من JWT عند الإنشاء. |
| **2026-05-26** | `185_unify_referrers.sql` | تعبئة `clients.referrers` JSONB من حقول legacy (`referrer_name/type/id`) لـ 29 زبون. |
| **2026-05-26** | `186_fix_golden_warranty_periods.sql` | **GAP-077:** تحويل `device_models.golden_warranty_periods` من string array إلى `[{months, label}]` objects لتمكين الحساب الرياضي للكفالة. |
| **2026-05-26** | *(كود فقط)* | **GAP-076:** إضافة dropdown "فترة كفالة العقد" في ContractForm + حساب `contract_warranty_end_date` في `contracts.ts POST`. **BR-7:** توثيق نظام الكفالات المزدوجة. |
| **2026-05-26** | `187_device_models_warranty_periods.sql` | إضافة `warranty_periods JSONB DEFAULT '[]'` لـ `device_models` — بنية `[{months, label, visits}]` لتخزين فترات الكفالة مع عدد الزيارات الخاصة بكل جهاز. |
| **2026-05-26** | `188_contracts_warranty_visits.sql` | إضافة `warranty_visits INT` لـ `contracts` — يخزن عدد الزيارات المتفق عليها لفترة الكفالة، ويُحسب منه الفاصل: `floor((warranty_months × 30) / warranty_visits)` أيام. |
| **2026-05-26** | *(كود فقط)* | **GAP-079 (جزئي):** حذف حقل "دورة الصيانة" من واجهة إضافة الجهاز (`DeviceManagement.tsx`) — عمود الجدول، فلتر القائمة، وعنصر الـ toggle. الحقل `maintenance_interval` في DB باقٍ مؤقتاً كـ legacy. |
| **2026-05-26** | `189_contracts_warranty_months.sql` | إضافة `warranty_months INT` لـ `contracts` — يخزن فترة كفالة العقد بالأشهر وينتج منه `contract_warranty_end_date`. |
| **2026-05-26** | `190_create_installed_devices.sql` | **Phase 2A:** إنشاء جدول `installed_devices` (8 حقول فيزيائية + `contract_id` FK)، backfill جميع `sale_contract` الـ10، إضافة `installed_device_id` على `contracts`، trigger `updated_at`. |
| **2026-05-26** | `191_installed_devices_trigger.sql` | **Phase 2A:** AFTER INSERT على `contracts` → إنشاء صف `installed_devices` تلقائياً وربط `installed_device_id` بشكل ذري. |
| **2026-05-26** | `192_sync_installed_device_trigger.sql` | **Phase 2B (انتقالي):** AFTER UPDATE على `contracts` → مزامنة الحقول الفيزيائية الـ8 إلى `installed_devices`. يُزال في Phase 2C بعد تحويل الكتابات مباشرةً. |
| **2026-05-26** | *(كود فقط)* | **Phase 2B:** تحويل `contractSelect` + جميع queries في `contracts.ts`, `openTasks.ts`, `customerCalls.ts` لقراءة الحقول الفيزيائية من `installed_devices d` عبر LEFT JOIN. إضافة `/api/installed-devices` endpoint جديد. |
| **2026-05-26** | `193_drop_sync_trigger.sql` | **Phase 2C:** حذف trigger المزامنة `trg_sync_installed_device` — الكتابات الآن تذهب مباشرةً لـ `installed_devices` في POST و PUT بدون الحاجة للـ trigger. الحقول الفيزيائية حُذفت من contracts INSERT/UPDATE. |
| **2026-06-17** | *(كود فقط — لا هجرة)* | **تدقيق نزاهة العقد (إضافة/تعديل/تسكير) — قبل ضبط الصلاحيات الجديدة.** **GAP-080:** توحيد فضاء معرّف منشئ البيعة على `hr_users.id` (`hrUserId` في حمولة الموظفين + `ContractForm`) + عرض «صاحب البيعة» في `ContractDetail`. *(لاحقاً أُلغي بـ GAP-083 — الاتجاه الصحيح هو `employees`).* **GAP-081:** منع التسكير عبر `edit` — التفعيل حصراً في `/approve` (`deriveContractWriteStatus` لا يُنتج `active`). **GAP-082:** حارس تفرّد خادمي ضد البيع المزدوج (409 على تكرار `source_task_offer_id`/`sale_reference_number`) + إصلاح قراءة العرض المُباع في `openTasks.get`. |
| **2026-06-17** | `298_contracts_sale_owner_to_employees.sql` | **GAP-083:** تصحيح نموذج نسبة البيعة — إعادة توجيه FK `sale_owner_id` من `hr_users(id)` إلى **`employees(id)` ON DELETE SET NULL** مع نقل البيانات عبر `hr_users.employee_id`. يلغي علاج GAP-080 (المنسدل يعرض كل الموظفين النشطين بـ`employees.id`) ويُذيب خطأ فضاء المعرّفات في التعبئة التلقائية. التسكير يبقى على `hr_users`. |
| **2026-06-17** | `299_contracts_permission_baseline.sql` | **أساس صلاحيات العقود + تنظيف:** مدير الشركة←كل القدرات GLOBAL؛ المشرفة←إزالة `assign_sale_owner`؛ **GAP-085:** حذف `contracts.approve` المكرّر (توحيد التسكير على `contracts.close`)؛ **GAP-084:** حذف `sales.can_close` الميت (وإعادة `/closers` إليه على `contracts.close`)؛ تنظيف الدور 2 (CASCADE يزيل المنح). |
| **2026-06-17** | *(كود فقط — لا هجرة)* | **GAP-086:** حارس تسليح في `ContractForm` يمنع مسح بنود العقد المستعادة عند فتح التعديل (الإجمالي 0). **GAP-087:** تمكين العامل GLOBAL عبر الفروع — إزالة حصر السوبر-أدمن من ترويسة سياق الفرع (`api.ts`/`authFetch.ts`) + فلتر إدارة داخل صفحة العقود + حارس صريح يمنع الإنشاء الصامت في الفرع الأساسي عند «كل الفروع». توحيد `/approve`+`/reject`+`canApproveDraft` على `contracts.close`. |
| **2026-07-27** | `390_draft_contract_device_integrity.sql` + كود | **GAP-088:** تثبيت قاعدة «المسودة بلا جهاز تشغيلي» في الواجهة والخادم وقاعدة البيانات؛ تمييز بيانات الجهاز المخطط عن سجل `installed_devices`، ومنع ربط أي جهاز بعقد غير نشط أو إعادة عقد ذي جهاز إلى `draft`. |
| **2026-09-09** | `457_contract_live_source_uniqueness.sql` + كود | **GAP-089 / الخطوة 3:** تجميد روابط مصدر العقد بعد الإنشاء، وتثبيت زبون وصاحب بيعة العقد الناتج عن زيارة، وفرض عقد حي واحد لكل عرض مقبول أو رقم بيعة حتى مع الطلبات المتزامنة، دون backfill للعقود التاريخية. |
| **2026-11-17** | *(كود فقط — لا هجرة)* | **GAP-090..092 / DEC-CT-19:** حالة العقد لا تُكتب من مهام تشغيل الجهاز؛ الإلغاء يوقف التوصيل والتركيب والتشغيل؛ القسط القابل للتحصيل = جدول مؤكَّد + عقد فعّال. **DEC-CT-20:** الدفعة الأولى بالدولار بسعر العقد مع إعادة تسعير المسودة عند تثبيت السعر. **DEC-CT-21:** المعادل بالدولار لسطور العقد في كشف الحساب. صفحة تفاصيل العقد: أرقام مالية من مصدر واحد (`contractDetailFinance.ts`)، المرتجع يُطرح، الملغى «أُبطل»، سجل الإلغاء، الكفالات، تفاصيل الدفعات، دمج «الأقساط المفتوحة» في جدول الأقساط.
| **2026-11-18** | *(كود فقط — لا هجرة)* | **DEC-CT-22:** النسخة القانونية v3 للأنواع الثلاثة (صيغة الزبون داخل المواد القانونية، جداول الجهاز والسعر والسداد، المبالغ بالحروف، عنوان الفرع ووسائل تواصله ومحاكم محافظته، الغرامة، الوعود، التعهدات). إصلاح طباعة الأقسام المتداخلة حرفياً في v2. **GAP-093 / DEC-CT-23:** كفالة العقد اختيار صريح.
| **2026-12-23** | *(كود فقط — لا هجرة)* | **DEC-CT-25:** النسخة القانونية v4: حذف المقدمة والقبول والاختصاص القضائي من الأنواع الثلاثة. ملحق تثبيت البيعة v2 بصيغة العقد نفسها، بالسعر المتفق عليه وحده دون حسم مشتق، وملحق واحد لكل عقد. |
| **2026-12-23** | *(كود فقط — لا هجرة)* | **DEC-CT-26:** قفل شروط العرض المسبق في العقد المرتبط به، في الخادم والواجهة (`contractOfferLock.ts`). التحقق من قبول العرض وزبونه عند الإنشاء دون زيارة. حفظ بنود العقد عند تعديل المسودة. |

# تدقيق نصوص واجهة Golden Group على DELL

نسخة مراجعة محلية على الفرع `codex/ui-audit-labels-dell-resume` من الأساس `ffe236136605a928f977d70360e3f584bf90a4ff`. تقرأ نتيجة DELL كمرشح مستقل للمقارنة مع تغييرات Asma قبل الدمج.

## ما تغيّر

- **التخطيط والتواصل.** تأخذ شاشات الفريق الاسم من بيانات التاريخ المحدد. يظهر اسم الزبون المصرّح به أولاً، وتظهر حالة جهة الاتصال والفريق تحته. انتقل معرّف جهة الاتصال إلى تفاصيل الدعم. تعتمد بطاقات التواصل على لقطة الفرع والتاريخ، وتحتفظ بتسميات `LEAD` و`FOP` و`OP` القائمة.
- **الزيارات والصيانة.** استُخدمت الأسماء العربية للمهام، وربط عرض سبب آخر محاولة بقائمة الإعدادات المعنية. تميّز الرسائل بين حفظ المسودة وتأكيد جدول الأقساط والاعتماد النهائي. تعرض الواجهة سبب منع التراجع وتربط بالزيارة أو المهمة إذا سمحت سياسة القراءة القائمة بذلك.
- **المبيعات والمالية.** عُرّبت طرق الدفع وفئات العقود ومراجع البيع في الشاشات التي روجعت، واختُصرت الشروحات البرمجية. فقدان تأكيد تسجيل الدفعة يوجّه إلى سجل الدفعات. بقيت القيم المالية والأرقام التجارية مستخدمة كما حفظها النظام.
- **الأجهزة والخدمة.** عُرّبت أحداث القطع والإحداثيات والأولويات. يظهر سبب منع نقل حيازة الجهاز، وتُرفق روابط المهام التي يمكن للمستخدم قراءتها.
- **الزبائن والطلبات.** استُبدلت المعرّفات المبهمة وأكواد الإسناد في المواضع المتتبّعة بتسميات عربية. تعرض تنبيهات التكرار المعلومة اللازمة لتصحيح الإدخال مع حجب هوية السجل المطابق.
- **الإدارة والموارد البشرية والتقارير.** تعرض بطاقة الدور اسمه المعروض ويظهر مفتاحه في إعدادات الدور المتقدمة للمخوّلين بإدارته. استُخدمت تسميات عربية للأدوار التاريخية المعروفة وحقول رقم الموظف. يظهر فشل جلب دليل التقارير منفصلاً عن غياب التقارير المتاحة. تستخدم مسارات الحفظ والإرسال التي روجعت رسائل تفرّق بين رفض الخادم وتعذّر تأكيد النتيجة.
- **الأخطاء.** يعرض معالج الطلبات المشترك رسائل عربية ويستخدم رقم المرجع الوارد من الخادم عند توفره. يحتفظ بمعلومات الاستجابة البرمجية التي تعتمد عليها المسارات القائمة، ويترك شاشة التعافي الحالية في موضعها.

## أدلة التحقق

- **الجرد الساكن.** فُتحت قائمتا نتائج التدقيق والتغطية في Library. الرقم 536 يمثل مواضع مرشحة، واستخدمت القائمة للعودة إلى المسارات في المصدر. اجتاز فرق Git فحص المسافات.
- **اختبارات الوحدة.** اجتاز Node مباشرة 17 اختباراً مركزاً في العرض المشترك والتواصل والتقارير. نجح اختباران إضافيان بقاعدة وهمية لمساري منع التراجع ونقل الحيازة، شَمِلا حجب مرجع السجل الواقع خارج نطاق القراءة.
- **المتصفح والبناء.** نسخة العمل المحلية تفتقر إلى اعتماديات التشغيل، ومنها `tsx` و`vite` و`react` و`typescript`. تعذّر تشغيل الواجهة بالمتصفح وإكمال البناء وفحص الأنواع وحزمة الاختبارات الكاملة. لم تُختبر إجراءات الإرسال الفعلية أو بيانات STAGING.
- **ما بقي للمراجعة.** يلزم المرور بالمتصفح على المسارات العادية وحالات الرفض وانقطاع الاستجابة باستخدام بيانات وهمية، ثم مقارنة نسخة DELL مع Asma. أسباب تاريخية أُزيلت من قائمة الإعدادات المتاحة قد تعرض «سبب غير محدد» إذا غاب الوصف المحفوظ. توجد مواضع مرشحة وأخطاء من مسارات نقل مستقلة لم يُثبت فحصها من طرف إلى طرف.

## Independent verification (2026-12-23)

- Installed the locked dependencies locally with `corepack pnpm install --frozen-lockfile --ignore-scripts`; no production connection or deployment.
- Web typecheck (the repository's `tsconfig.typecheck.json`), API typecheck, and Vite production build all passed. Vite emitted a chunk-size warning only.
- Ran 325 unit-test files (1,722 cases). Initial result: 1,687 passed, 33 failed, 2 skipped. The exact seven failing test files were repeated in a separate clean `ffe2361` baseline checkout, without DATABASE_URL. 32 failures reproduced there: 27 delivery/gift/gold-card reversal cases (the test harness tries local PostgreSQL or yields mismatched assertions), and 5 pre-existing source-contract assertions. The one additional failing static assertion expected exact destructuring syntax `availableTeams, loadData`; the updated test retains the old endpoint prohibition and checks the actual snapshot-backed source and current date/branch gating. No runtime source was changed during this verification.
- Re-ran full test suite after the test adjustment: 1,688 passed, 32 failed, 2 skipped. The exact 32 failing case identities match the clean baseline. Focused telemarketing and UI errors: 8/8 passed. `git diff --check` passes (line-ending warning only). The full suite is not green because of baseline failures. Browser acceptance and comparison with Asma's local branch remain outstanding. No commit, merge, push, or deployment.
## Consolidation on Asma (2026-12-23)

- Both original worktrees were left unchanged. The DELL candidate was imported to local branch feat/ui-text-audit-unified from the shared ffe2361 base, and the original Asma patch was applied using a three-way merge. The overlapping hunks were reviewed; duplicates were consolidated instead of blindly overwriting one candidate.
- Retained branch-scoped historical role display names, server-resolved contact team names, shared contact target status labels, approved support-only reference placement and advanced role-key field, and removal of raw names in task, visit, and notification screens.
- Transport failures and uncertain writes now use a single shared public error formatting policy. Safe Arabic domain refusals and explicit translations of known validation errors are kept; raw or unsafe responses are rejected. No automatic retry of writes.
- Full browser acceptance using synthetic data, merging into dev, and deployment are separate from this local consolidated branch.
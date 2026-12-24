import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTabularReport, type TabularReportColumn } from './tabularReportCatalog.js';
import { buildTabularReportExcel, parseExcelReportTemporalValue, writeTabularReportExcelFile } from './tabularReportExcel.js';

test('Excel report dates accept ISO values persisted by PostgreSQL snapshots', () => {
  const value = parseExcelReportTemporalValue('2026-08-31T00:00:00.000Z', 'date');
  assert.ok(value);
  assert.equal(value.toISOString(), '2026-08-31T00:00:00.000Z');
  assert.equal(parseExcelReportTemporalValue('not-a-date', 'date'), null);
});

test('streaming Excel writer consumes bounded batches and creates a readable workbook', async () => {
  const definition = findTabularReport('work_files.names_file');
  assert.ok(definition);
  const filename = join(tmpdir(), `golden-report-test-${randomUUID()}.xlsx`);
  async function* batches() {
    yield [{ sourceType: 'اقتراح مباشر', candidateName: 'الأول', candidateAddedDate: '2026-09-01' }];
    yield [{ sourceType: 'لائحة أسماء', candidateName: 'الثاني', candidateAddedDate: '2026-09-01' }];
  }
  try {
    await writeTabularReportExcelFile(definition, batches(), {
      scope: 'BRANCH', branchIds: [1], generatedAt: new Date('2026-09-01T08:00:00Z'), rowCount: 2,
    }, filename);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await readFile(filename) as unknown as ExcelJS.Buffer);
    const sheet = workbook.getWorksheet('التقرير');
    assert.ok(sheet);
    assert.equal(sheet.getCell('A5').value, 'اقتراح مباشر');
    assert.equal(sheet.getCell('A6').value, 'لائحة أسماء');
  } finally { await unlink(filename).catch(() => undefined); }
});

test('Excel export is a real readable XLSX with the canonical report columns', async () => {
  const definition = findTabularReport('work_files.geo_supervisors');
  assert.ok(definition);
  const buffer = await buildTabularReportExcel(definition, [{
    employeeName: 'مشرفة اختبار',
    departmentName: 'قسم اختبار',
    geoUnitName: 'حي اختبار',
    leadCount: 3,
    salesFollowUpCount: 2,
    fopClosedDemoCount: 4,
    opClosedDemoCount: 5,
    lastVisitAt: '2026-08-25T08:30:00.000Z',
    lastVisitTechnicianName: 'فني اختبار',
  }], { scope: 'ASSIGNED', branchIds: [3], generatedAt: new Date('2026-08-25T10:00:00.000Z') });

  assert.equal(buffer.subarray(0, 2).toString(), 'PK');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const worksheet = workbook.getWorksheet('التقرير');
  assert.ok(worksheet);
  assert.equal(worksheet.getCell('A4').value, 'المشرفة');
  assert.equal(worksheet.getCell('A5').value, 'مشرفة اختبار');
  assert.equal(worksheet.getCell('B4').value, 'قسم المشرفة');
  assert.equal(worksheet.getCell('D5').value, 3);
  assert.equal(worksheet.getCell('F4').value, 'زبائن FOP');
  assert.equal(worksheet.getCell('F5').value, 4);
  assert.equal(worksheet.getCell('G5').value, 5);
});

test('geographic portfolio export preserves numeric counts and evaluation metadata', async () => {
  const definition = findTabularReport('performance.geographic_portfolio');
  assert.ok(definition);
  const buffer = await buildTabularReportExcel(definition, [{
    governorateName: 'دمشق', regionName: 'دمشق', subareaName: 'المزة',
    totalCustomers: 100, fopCustomers: 20, leadCustomers: 5, suggestedCustomers: 60, opCustomers: 15,
    challengerDevices: 9, aquanovaDevices: 1, safeLifeDevices: 0, otherDevices: 2,
    periodicDueTodayDevices: 3, overduePeriodicDevices: 4,
    areaEvaluation: 'جيدة', evaluationConfidence: 'متوسطة', evaluationCount: 7,
    latestEvaluationDate: '2026-08-29',
  }], { scope: 'BRANCH', branchIds: [3], generatedAt: new Date('2026-08-30T08:00:00.000Z') });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const worksheet = workbook.getWorksheet('التقرير');
  assert.ok(worksheet);
  assert.equal(worksheet.getCell('D4').value, 'إجمالي الزبائن');
  assert.equal(worksheet.getCell('D5').value, 100);
  assert.equal(worksheet.getCell('M5').value, 3);
  assert.equal(worksheet.getCell('N5').value, 4);
  assert.equal(worksheet.getCell('O5').value, 'جيدة');
  assert.equal(worksheet.getCell('Q5').value, 7);
  assert.ok(worksheet.getCell('R5').value instanceof Date);
});

test('sales follow-up export preserves the agreed Arabic columns and execution date', async () => {
  const definition = findTabularReport('performance.sales_follow_up_tasks');
  assert.ok(definition);
  const buffer = await buildTabularReportExcel(definition, [{
    supervisorName: 'مشرفة اختبار', technicianName: 'فني اختبار', customerName: 'زبون اختبار',
    governorateName: 'دمشق', regionName: 'دمشق', subareaName: 'المزة', neighborhoodName: 'الشيخ سعد',
    taskType: 'عرض جهاز', taskResult: 'تقديم عرض',
    executedDate: '2026-08-30', resultNotes: 'تم تسجيل النتيجة',
  }], { scope: 'BRANCH', branchIds: [3], generatedAt: new Date('2026-08-30T08:00:00.000Z') });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const worksheet = workbook.getWorksheet('التقرير');
  assert.ok(worksheet);
  assert.equal(worksheet.getCell('A4').value, 'المشرفة');
  assert.equal(worksheet.getCell('H4').value, 'نوع المهمة');
  assert.equal(worksheet.getCell('H5').value, 'عرض جهاز');
  assert.equal(worksheet.getCell('I4').value, 'نتيجة المهمة');
  assert.equal(worksheet.getCell('I5').value, 'تقديم عرض');
  assert.ok(worksheet.getCell('J5').value instanceof Date);
  assert.equal(worksheet.getCell('K5').value, 'تم تسجيل النتيجة');
});

test('names file export preserves one candidate row and Arabic source terminology', async () => {
  const definition = findTabularReport('work_files.names_file');
  assert.ok(definition);
  const buffer = await buildTabularReportExcel(definition, [{
    sourceType: 'لائحة أسماء', referralSheetNumber: 77, candidateAddedDate: '2026-08-31',
    referralSheetDate: '2026-08-30', mediatorVisitDate: '2026-08-30', accompanyingTechnician: 'فني اختبار',
    mediatorName: 'وسيط اختبار', mediatorType: 'زبون', mediatorAddress: 'المزة', mediatorContactNumber: '0999000000',
    giftPromiseStatus: 'موعود', candidateName: 'اسم اختبار', candidateStatus: 'مقترح',
    candidateOutcome: 'ما زال اسماً مقترحاً', duplicateStatus: 'غير مكرر', governorateName: 'دمشق',
    regionName: 'دمشق', subareaName: 'المزة', neighborhoodName: 'الشيخ سعد', detailedAddress: 'عنوان اختبار',
    primaryContactNumber: '0999111111', additionalContactNumbers: '0999222222', occupation: 'تاجر', candidateNotes: 'ملاحظة',
  }], { scope: 'BRANCH', branchIds: [3], generatedAt: new Date('2026-08-31T08:00:00.000Z') });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const worksheet = workbook.getWorksheet('التقرير');
  assert.ok(worksheet);
  assert.equal(worksheet.getCell('A4').value, 'مصدر الاسم');
  assert.equal(worksheet.getCell('A5').value, 'لائحة أسماء');
  assert.equal(worksheet.getCell('B5').value, 77);
  assert.ok(worksheet.getCell('C5').value instanceof Date);
  assert.equal(worksheet.getCell('L4').value, 'الاسم المقترح');
  assert.equal(worksheet.getCell('L5').value, 'اسم اختبار');
});

test('service dues export preserves the financial snapshot columns and values', async () => {
  const definition = findTabularReport('service.dues');
  assert.ok(definition);
  const buffer = await buildTabularReportExcel(definition, [{
    governorateName: 'طرطوس', regionName: 'منطقة طرطوس', subareaName: 'مدينة طرطوس', neighborhoodName: 'حي اختبار',
    customerName: 'زبون اختبار', receivableSource: 'عقد C-1',
    receivableSourceKind: 'قيمة العقد', deviceModelName: 'تشالنجر',
    sourceEventDate: '2026-08-10', dueDate: '2026-09-01',
    contractFinalValue: 120000, agreedPaymentType: 'تقسيط', installmentDueAmount: 30000,
    contractCollectedTotal: 100000, contractRemainingBalance: 20000,
    lastPaymentDate: '2026-08-20', lastPaymentAmount: 10000, lastPaymentMethod: 'شام كاش', collectionOwnerName: 'موظف تحصيل',
    sellerName: 'بائع', saleCloserName: 'موظف إغلاق البيع', latestCollectionResult: 'تم التسديد جزئياً',
    latestCollectedAmount: 10000,
  }], { scope: 'BRANCH', branchIds: [1002], generatedAt: new Date('2026-09-02T08:00:00.000Z') });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const worksheet = workbook.getWorksheet('التقرير');
  assert.ok(worksheet);
  assert.equal(worksheet.getCell('G4').value, 'نوع مصدر الاستحقاق');
  assert.equal(worksheet.getCell('G5').value, 'قيمة العقد');
  assert.equal(worksheet.getCell('H4').value, 'نوع الجهاز');
  assert.equal(worksheet.getCell('H5').value, 'تشالنجر');
  assert.equal(worksheet.getCell('J4').value, 'تاريخ الاستحقاق');
  assert.ok(worksheet.getCell('J5').value instanceof Date);
  assert.equal(worksheet.getCell('K4').value, 'قيمة العقد');
  assert.equal(worksheet.getCell('K5').value, 120000);
  assert.equal(worksheet.getCell('L4').value, 'نظام السداد المتفق عليه');
  assert.equal(worksheet.getCell('O4').value, 'طريقة آخر دفعة');
  assert.equal(worksheet.getCell('O5').value, 'شام كاش');
  assert.equal(worksheet.getCell('R5').value, 30000);
});

async function exportAndRead(columns: TabularReportColumn[], rows: object[]) {
  const definition = findTabularReport('work_files.names_file');
  assert.ok(definition);
  const filename = join(tmpdir(), `golden-report-test-${randomUUID()}.xlsx`);
  async function* batches() { yield rows; }
  try {
    await writeTabularReportExcelFile(definition, batches(), {
      scope: 'GLOBAL', branchIds: [], generatedAt: new Date('2026-09-01T08:00:00Z'), rowCount: rows.length, columns,
    }, filename);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await readFile(filename) as unknown as ExcelJS.Buffer);
    const sheet = workbook.getWorksheet('التقرير');
    assert.ok(sheet);
    return sheet;
  } finally { await unlink(filename).catch(() => undefined); }
}

// A reader shows a cell's UTC fields, so these hold on a server in any time zone.
test('exported dates keep their day and timestamps show Damascus time', async () => {
  const sheet = await exportAndRead([
    { key: 'day', titleAr: 'يوم', type: 'date', width: 10 },
    { key: 'instant', titleAr: 'لحظة', type: 'datetime', width: 10 },
    { key: 'wallClock', titleAr: 'وقت محلي', type: 'datetime', width: 10 },
  ], [{ day: '2026-12-25', instant: '2026-12-24T22:30:00.000Z', wallClock: '2026-12-21T14:01:20' }]);
  assert.equal((sheet.getCell('A5').value as Date).toISOString().slice(0, 16), '2026-12-25T00:00');
  assert.equal((sheet.getCell('B5').value as Date).toISOString().slice(0, 16), '2026-12-25T01:30');
  assert.equal((sheet.getCell('C5').value as Date).toISOString().slice(0, 16), '2026-12-21T14:01');
});

test('exported amounts are numbers, percentages carry their sign, and distance is in kilometres', async () => {
  const sheet = await exportAndRead([
    { key: 'amount', titleAr: 'المبلغ', type: 'decimal', width: 10 },
    { key: 'rate', titleAr: 'النسبة', type: 'percent', width: 10 },
    { key: 'roadDistanceMeters', titleAr: 'المسافة (كم)', type: 'decimal', width: 10 },
    { key: 'phone', titleAr: 'الهاتف', type: 'text', width: 10 },
  ], [{ amount: '20000000.50', rate: '66.7', roadDistanceMeters: '850', phone: '0999000000' }]);
  assert.equal(sheet.getCell('A5').value, 20000000.5);
  assert.equal(sheet.getCell('B5').value, 66.7);
  assert.equal(sheet.getCell('B5').numFmt, '0.0"%"');
  assert.equal(sheet.getCell('C5').value, 0.85);
  assert.equal(sheet.getCell('D5').value, '0999000000');
});

test('a report with sections exports the section row and leaves button columns out', async () => {
  const sheet = await exportAndRead([
    { key: 'name', titleAr: 'الاسم', type: 'text', width: 10, headerGroup: 'أساسي' },
    { key: 'a1', titleAr: 'المنفذة', type: 'integer', width: 10, headerGroup: 'أحمد' },
    { key: 'a2', titleAr: 'الباقية', type: 'integer', width: 10, headerGroup: 'أحمد' },
    { key: 'b1', titleAr: 'المنفذة', type: 'integer', width: 10, headerGroup: 'سارة' },
    { key: 'showDetails', titleAr: 'التفاصيل', type: 'text', width: 10 },
  ], [{ name: 'مسار', a1: 1, a2: 2, b1: 3, showDetails: 'عرض التفاصيل' }]);
  assert.deepEqual(['A4', 'B4', 'C4', 'D4'].map(cell => sheet.getCell(cell).value), ['أساسي', 'أحمد', 'أحمد', 'سارة']);
  assert.deepEqual(['A5', 'B5', 'C5', 'D5'].map(cell => sheet.getCell(cell).value), ['الاسم', 'المنفذة', 'الباقية', 'المنفذة']);
  assert.equal(sheet.getCell('E5').value, null);
  assert.equal(sheet.getCell('D6').value, 3);
});

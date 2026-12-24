import ExcelJS from 'exceljs';
import type { TabularReportDefinition } from './tabularReportCatalog.js';
import type { TabularReportColumn } from './tabularReportCatalog.js';
import type { ScopeMode } from './metricsCatalog.js';

interface ExcelReportMetadata {
  scope: ScopeMode;
  branchIds: number[];
  generatedAt: Date;
  exportedAt?: Date;
  columns?: TabularReportColumn[];
}

interface StreamingExcelReportMetadata extends ExcelReportMetadata {
  rowCount: number;
}

const REPORT_TIME_ZONE = 'Asia/Damascus';
const ROAD_DISTANCE_KEY = 'roadDistanceMeters';
const NUMERIC_TYPES = new Set<TabularReportColumn['type']>(['integer', 'decimal', 'percent']);
const NUMBER_FORMATS: Partial<Record<TabularReportColumn['type'], string>> = {
  integer: '#,##0',
  decimal: '#,##0.00',
  // Snapshots hold 0–100, so the sign is literal text: Excel's own % would multiply by 100.
  percent: '0.0"%"',
  datetime: 'yyyy-mm-dd hh:mm',
  date: 'yyyy-mm-dd',
};
const WALL_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: REPORT_TIME_ZONE, hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

/** Company-local clock reading of an instant, held in the UTC fields that Excel cells are written from. */
function toReportWallClock(instant: Date): Date {
  const part = Object.fromEntries(WALL_CLOCK.formatToParts(instant).map(item => [item.type, Number(item.value)]));
  return new Date(Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second));
}

/**
 * Excel cells carry no zone and ExcelJS writes a Date's UTC fields, so the returned
 * Date holds the reading to display in UTC. A local-midnight Date would be written as
 * the day before on any server east of Greenwich.
 */
export function parseExcelReportTemporalValue(value: unknown, type: 'date' | 'datetime'): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : toReportWallClock(value);
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (type === 'date') {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return date;
      return null;
    }
  }
  // A timestamp without a zone is already a wall-clock reading.
  const hasNoZone = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  const date = new Date(hasNoZone ? `${text.replace(' ', 'T')}Z` : text);
  if (Number.isNaN(date.getTime())) return null;
  return hasNoZone ? date : toReportWallClock(date);
}

/** PostgreSQL numerics reach the snapshot as text; Excel must get a number or it cannot sum the column. */
export function excelReportCellValue(row: object, column: TabularReportColumn): ExcelJS.CellValue {
  const value = (row as Record<string, unknown>)[column.key];
  if (value == null) return null;
  if (column.type === 'date' || column.type === 'datetime') {
    return parseExcelReportTemporalValue(value, column.type) ?? (value as ExcelJS.CellValue);
  }
  if (NUMERIC_TYPES.has(column.type)) {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) return value as ExcelJS.CellValue;
    if (column.key !== ROAD_DISTANCE_KEY) return number;
    // The snapshot keeps metres under a kilometre title; the page converts the same way.
    return number > 0 ? number / 1000 : null;
  }
  if (column.type === 'link' && typeof value === 'string' && value) return { text: 'فتح الموقع', hyperlink: value };
  return value as ExcelJS.CellValue;
}

function styleDataRow(row: ExcelJS.Row, columns: TabularReportColumn[]): void {
  row.eachCell((cell, columnIndex) => {
    const column = columns[columnIndex - 1];
    cell.alignment = {
      horizontal: NUMERIC_TYPES.has(column.type) || column.type === 'link' ? 'center' : 'right',
      vertical: 'middle',
      wrapText: column.type === 'text',
    };
    const format = column.key === ROAD_DISTANCE_KEY ? '#,##0.000' : NUMBER_FORMATS[column.type];
    if (format) cell.numFmt = format;
  });
}

/** Button columns open a page in the CRM and mean nothing in a file. */
function exportableColumns(columns: TabularReportColumn[]): TabularReportColumn[] {
  return columns.filter(column => column.key !== 'showDetails');
}

function hasHeaderGroups(columns: TabularReportColumn[]): boolean {
  return columns.some(column => column.headerGroup);
}

function styleHeaderCell(cell: ExcelJS.Cell, color: string): void {
  cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } };
  cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
}

/**
 * Writes the column titles, preceded by a section row when the report has sections:
 * without it, a report that repeats the same titles per section is unreadable.
 * Returns the row number of the column titles.
 */
function writeHeader(sheet: ExcelJS.Worksheet, columns: TabularReportColumn[]): number {
  const grouped = hasHeaderGroups(columns);
  if (grouped) {
    let from = 0;
    columns.forEach((column, index) => {
      const title = column.headerGroup ?? '';
      if (index + 1 < columns.length && (columns[index + 1].headerGroup ?? '') === title) return;
      if (index > from) sheet.mergeCells(4, from + 1, 4, index + 1);
      const cell = sheet.getCell(4, from + 1);
      cell.value = title;
      styleHeaderCell(cell, 'FF0F172A');
      from = index + 1;
    });
  }
  const headerRowNumber = grouped ? 5 : 4;
  const header = sheet.getRow(headerRowNumber);
  header.values = columns.map(column => column.titleAr);
  header.eachCell(cell => styleHeaderCell(cell, 'FF1E3A5F'));
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: columns.length } };
  return headerRowNumber;
}

function reportTime(date: Date): string {
  return date.toLocaleString('ar-SY', { timeZone: REPORT_TIME_ZONE });
}

export async function buildTabularReportExcel(
  definition: TabularReportDefinition,
  rows: object[],
  metadata: ExcelReportMetadata,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const columns = exportableColumns(metadata.columns ?? definition.columns);
  workbook.creator = 'Golden CRM';
  workbook.created = metadata.generatedAt;
  workbook.modified = metadata.generatedAt;

  const worksheet = workbook.addWorksheet('التقرير', {
    views: [{ rightToLeft: true, state: 'frozen', ySplit: hasHeaderGroups(columns) ? 5 : 4 }],
    properties: { defaultRowHeight: 21 },
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  worksheet.mergeCells(1, 1, 1, columns.length);
  const title = worksheet.getCell(1, 1);
  title.value = definition.titleAr;
  title.font = { name: 'Arial', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
  title.alignment = { horizontal: 'center', vertical: 'middle' };
  worksheet.getRow(1).height = 30;

  worksheet.mergeCells(2, 1, 2, columns.length);
  const description = worksheet.getCell(2, 1);
  description.value = definition.descriptionAr;
  description.font = { name: 'Arial', size: 10, color: { argb: 'FF475569' } };
  description.alignment = { horizontal: 'right', vertical: 'middle' };

  worksheet.mergeCells(3, 1, 3, columns.length);
  const meta = worksheet.getCell(3, 1);
  const scopeLabel = metadata.scope === 'GLOBAL' ? 'كل الفروع' : metadata.scope === 'BRANCH' ? 'نطاق الفروع' : 'السجلات المسندة';
  const exportedAt = metadata.exportedAt ?? metadata.generatedAt;
  meta.value = `النطاق: ${scopeLabel} | وقت التوليد: ${reportTime(metadata.generatedAt)} | وقت التصدير: ${reportTime(exportedAt)} | عدد الصفوف: ${rows.length}`;
  meta.font = { name: 'Arial', size: 9, color: { argb: 'FF64748B' } };
  meta.alignment = { horizontal: 'right', vertical: 'middle' };

  const headerRowNumber = writeHeader(worksheet, columns);
  const headerRow = worksheet.getRow(headerRowNumber);
  headerRow.height = 28;
  headerRow.eachCell(cell => {
    cell.border = { bottom: { style: 'medium', color: { argb: 'FF0F766E' } } };
  });

  for (const row of rows) {
    const excelRow = worksheet.addRow(columns.map(column => excelReportCellValue(row, column)));
    styleDataRow(excelRow, columns);
    excelRow.eachCell(cell => {
      cell.font = { name: 'Arial', size: 10, color: { argb: 'FF0F172A' } };
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFE2E8F0' } } };
    });
  }

  columns.forEach((column, index) => {
    worksheet.getColumn(index + 1).width = column.width;
  });
  worksheet.pageSetup.printTitlesRow = `1:${headerRowNumber}`;
  worksheet.pageSetup.margins = { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 };

  const bytes = await workbook.xlsx.writeBuffer();
  return Buffer.from(bytes);
}

export async function writeTabularReportExcelFile(
  definition: TabularReportDefinition,
  batches: AsyncIterable<object[]>,
  metadata: StreamingExcelReportMetadata,
  filename: string,
): Promise<void> {
  const columns = exportableColumns(metadata.columns ?? definition.columns);
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename, useStyles: true, useSharedStrings: false });
  // Excel's 1,048,576 rows minus the title rows, including the optional section row.
  const maxDataRowsPerSheet = 1_048_571;
  let sheetNumber = 0;
  let dataRowsInSheet = 0;
  let worksheet: ExcelJS.Worksheet;

  const createSheet = () => {
    sheetNumber += 1;
    const sheet = workbook.addWorksheet(sheetNumber === 1 ? 'التقرير' : `التقرير ${sheetNumber}`, {
      views: [{ rightToLeft: true, state: 'frozen', ySplit: hasHeaderGroups(columns) ? 5 : 4 }],
      properties: { defaultRowHeight: 21 },
    });
    sheet.mergeCells(1, 1, 1, columns.length);
    const title = sheet.getCell(1, 1);
    title.value = definition.titleAr;
    title.font = { name: 'Arial', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
    title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    title.alignment = { horizontal: 'center', vertical: 'middle' };
    sheet.mergeCells(2, 1, 2, columns.length);
    sheet.getCell(2, 1).value = definition.descriptionAr;
    sheet.mergeCells(3, 1, 3, columns.length);
    const exportedAt = metadata.exportedAt ?? metadata.generatedAt;
    sheet.getCell(3, 1).value = `وقت التوليد: ${reportTime(metadata.generatedAt)} | وقت التصدير: ${reportTime(exportedAt)} | عدد الصفوف: ${metadata.rowCount}`;
    columns.forEach((column, index) => { sheet.getColumn(index + 1).width = column.width; });
    sheet.getRow(writeHeader(sheet, columns)).commit();
    dataRowsInSheet = 0;
    return sheet;
  };

  worksheet = createSheet();
  for await (const batch of batches) {
    for (const row of batch) {
      if (dataRowsInSheet >= maxDataRowsPerSheet) {
        worksheet.commit();
        worksheet = createSheet();
      }
      const excelRow = worksheet.addRow(columns.map(column => excelReportCellValue(row, column)));
      styleDataRow(excelRow, columns);
      excelRow.commit();
      dataRowsInSheet += 1;
    }
  }
  worksheet.commit();
  await workbook.commit();
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApplicationOptions } from './publicApplicationOptions.js';

test('application options group lists in the given order', () => {
  const options = buildApplicationOptions([
    { category: 'certificate', value: 'شهادة ثانوية' },
    { category: 'certificate', value: 'ماجستير' },
    { category: 'foreign_language', value: 'الإنجليزية' },
    { category: 'gender', value: 'ذكر' },
    { category: 'gender', value: 'انثى' },
    { category: 'major:شهادة ثانوية', value: 'علمي' },
    { category: 'major:شهادة ثانوية', value: 'أدبي' },
    { category: 'marital_status', value: 'عازب' },
  ]);

  assert.deepEqual(options, {
    genders: ['ذكر', 'انثى'],
    maritalStatuses: ['عازب'],
    certificates: ['شهادة ثانوية', 'ماجستير'],
    majorsByCertificate: { 'شهادة ثانوية': ['علمي', 'أدبي'], 'ماجستير': [] },
    foreignLanguages: ['الإنجليزية'],
  });
});

test('majors of an unlisted certificate and duplicate values are dropped', () => {
  const options = buildApplicationOptions([
    { category: 'certificate', value: 'دبلوم' },
    { category: 'major:بكالوريوس', value: 'محاسبة' },
    { category: 'gender', value: 'ذكر' },
    { category: 'gender', value: 'ذكر' },
  ]);

  assert.deepEqual(options.majorsByCertificate, { 'دبلوم': [] });
  assert.deepEqual(options.genders, ['ذكر']);
  assert.deepEqual(options.foreignLanguages, []);
});

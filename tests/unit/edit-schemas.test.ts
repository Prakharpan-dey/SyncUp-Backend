import { describe, it, expect } from 'vitest';

import { createSubjectSchema, updateSubjectSchema } from '../../src/modules/attendance/attendance.schema.js';
import { createSeriesSchema, updateSeriesSchema } from '../../src/modules/task-series/task-series.schema.js';
import { createTaskSchema, updateTaskSchema } from '../../src/modules/tasks/tasks.schema.js';

/** Zod applies defaults after `.partial()`, so edits reset what they left out. */
describe('edits change only what they mention', () => {
  it('adds nothing of its own', () => {
    expect(updateTaskSchema.parse({ title: 'T' })).toEqual({ title: 'T' });
    expect(updateSeriesSchema.parse({ title: 'S' })).toEqual({ title: 'S' });
    expect(updateSubjectSchema.parse({ name: 'DBMS' })).toEqual({ name: 'DBMS' });
  });

  it('still fills the defaults in when creating', () => {
    expect(createTaskSchema.parse({ title: 'T' }).priority).toBe('medium');
    expect(createSeriesSchema.parse({ title: 'S', weekdays: '1', starts_on: '2026-12-25' }).priority).toBe('medium');
    expect(createSubjectSchema.parse({ name: 'DBMS' }).threshold_pct).toBe(75);
  });

  it('takes null as "cleared", but not for a title', () => {
    expect(updateTaskSchema.parse({ due_time: null, due_date: null })).toEqual({ due_time: null, due_date: null });
    expect(updateSeriesSchema.parse({ due_time: null })).toEqual({ due_time: null });
    expect(updateTaskSchema.safeParse({ title: null }).success).toBe(false);
  });
});

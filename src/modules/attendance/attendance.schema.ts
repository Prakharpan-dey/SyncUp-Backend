import { z } from 'zod';
import { isoDateSchema } from '../../core/validation/params.js';

// No default in here: see tasks.schema.ts. Renaming a subject reset its target.
const subjectFields = z.object({
  // The app creates subjects offline and names them itself; keeping its id is
  // what lets later edits, deletes and logged classes find the row.
  id: z.string().uuid().optional(),
  name: z.string().min(1).max(150),
  // The app sends null for a subject with no code. Rejecting it failed every
  // such create with a 422, which the app treats as final and drops.
  code: z.string().max(30).nullish(),
  threshold_pct: z.number().int().min(0).max(100),
});

export const createSubjectSchema = subjectFields.extend({
  threshold_pct: subjectFields.shape.threshold_pct.default(75),
});

export const updateSubjectSchema = subjectFields.omit({ id: true }).partial();

export const logSessionSchema = z.object({
  id: z.string().uuid().optional(),
  session_date: isoDateSchema,
  status: z.enum(['present', 'absent']),
});

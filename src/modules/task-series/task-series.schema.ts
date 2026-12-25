import { z } from 'zod';
import { descriptionField, tagsField } from '../../core/validation/limits.js';

import { isoDateSchema, isoTimeSchema, weekdaysSchema } from '../../core/validation/params.js';

// No defaults in here, and null means cleared: see tasks.schema.ts.
const seriesFields = z.object({
  // Client-owned, like tasks: the device mints the id so an offline create and
  // its retry land on the same row.
  id: z.string().uuid().optional(),
  title: z.string().min(1).max(255),
  description: descriptionField.nullish(),
  priority: z.enum(['high', 'medium', 'low']),
  tags: tagsField.optional(),
  weekdays: weekdaysSchema,
  due_time: isoTimeSchema.nullish(),
  starts_on: isoDateSchema,
  ends_on: isoDateSchema.nullish(),
  generated_through: isoDateSchema.nullish(),
});

export const createSeriesSchema = seriesFields.extend({
  priority: seriesFields.shape.priority.default('medium'),
});

export const updateSeriesSchema = seriesFields
  .partial()
  .extend({
    // Stopping a series clears this rather than deleting the row, so completed
    // occurrences keep pointing at something that explains them.
    active: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'At least one field required' });

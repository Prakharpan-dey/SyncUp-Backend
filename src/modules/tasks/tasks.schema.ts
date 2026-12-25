import { z } from 'zod';
import { descriptionField, tagsField } from '../../core/validation/limits.js';
import { isoDateSchema, isoTimeSchema } from '../../core/validation/params.js';

// No defaults in here. Zod applies a default even after `.partial()`, so an edit
// that left a field out put it back to the default instead of leaving it alone.
// Optional fields accept null, which is how the app says "cleared".
const taskFields = z.object({
  // The client owns the id. Tasks are created offline and referenced by that
  // id immediately — by the toggle, the edit and the delete — so a
  // server-assigned id would leave the device holding one the server has never
  // seen, and every later write would 404. Optional: callers that do not
  // supply one still get a generated id.
  id: z.string().uuid().optional(),
  title: z.string().min(1).max(255),
  description: descriptionField.nullish(),
  due_date: isoDateSchema.nullish(),
  priority: z.enum(['high', 'medium', 'low']),
  tags: tagsField.optional(),
  sharing_override: z.enum(['inherit', 'none', 'summary', 'selected', 'all']).nullish(),
  due_time: isoTimeSchema.nullish(),
  series_id: z.string().uuid().nullish(),
});

export const createTaskSchema = taskFields.extend({
  priority: taskFields.shape.priority.default('medium'),
});

export const updateTaskSchema = taskFields.partial().refine(
  data => Object.keys(data).length > 0, { message: 'At least one field required' },
);

/**
 * Where a tick should end up, rather than "the other way round".
 *
 * An empty body still flips it, which is all apps up to 1.0.1 send. But a flip
 * whose reply was lost gets sent again, and the second one undid the first.
 * Saying which state is wanted makes sending it twice harmless.
 */
export const toggleTaskSchema = z.object({
  completed: z.boolean().optional(),
  /** When it was ticked on the phone, which may be hours before it syncs. */
  completed_at: z.string().max(40).datetime({ offset: true }).optional(),
});

// Note: no `user_id` here on purpose. Tasks are always scoped to the
// authenticated caller — accepting a user_id would look like an impersonation
// parameter and become one the moment someone wired it into the service.
export const taskQuerySchema = z.object({
  status: z.enum(['pending', 'completed']).optional(),
  priority: z.enum(['high', 'medium', 'low']).optional(),
});

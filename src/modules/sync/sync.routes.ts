import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { authGuard } from '../../core/middleware/auth.middleware.js';
import { SyncService } from './sync.service.js';

const service = new SyncService();

// Any string is taken: one that makes no sense gets the full answer, which is
// always right, where a refusal would leave the app unable to sync at all.
const querySchema = z.object({ since: z.string().max(64).optional().catch(undefined) });

export async function syncRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authGuard);

  // GET /sync?since=<cursor from the last answer>
  app.get('/', async (request, reply) => {
    const { since } = querySchema.parse(request.query);
    return reply.send(await service.changes(request.userId, since));
  });
}

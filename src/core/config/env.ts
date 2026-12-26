import { z } from 'zod';
import 'dotenv/config';

const envSchema = z.object({
    PORT: z.coerce.number().default(3000),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),

    // Whether this process also does the workers' job: email, push, feed posts
    // and the daily timers. Off, they need a process of their own
    // (`npm run worker`). Running both is safe, only pointless.
    RUN_WORKERS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

    JWT_ACCESS_SECRET: z.string().min(32),
    JWT_ACCESS_EXPIRY: z.string().default('15m'),
    JWT_REFRESH_EXPIRY_DAYS: z.coerce.number().default(30),

    DATABASE_POOL_MAX: z.coerce.number().default(10),

    // Public base URL of THIS API. Emailed verification and reset links point
    // here, because they are completed in the browser — a custom scheme would
    // render as a blank page in desktop webmail.
    //
    // Optional here and defaulted below, but required in production: see the
    // refinement on the schema.
    PUBLIC_APP_URL: z.string().url().optional(),

    // Resend's HTTP API key. Preferred over SMTP because many PaaS providers
    // (Railway included) block outbound SMTP ports entirely. Defaults to
    // SMTP_PASS when the host is Resend, since it is the same credential.
    RESEND_API_KEY: z.string().optional(),

    // Only read to find that key in an older setup; nothing is sent over SMTP.
    SMTP_HOST: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    /** The From line, e.g. `SyncUp <noreply@example.com>`. */
    SMTP_FROM: z.string().optional(),

    // Support inbox that in-app reports are emailed to. Unset, reports are
    // still stored, just not mailed.
    REPORTS_EMAIL: z.string().email().optional(),
});

/**
 * A localhost fallback is right for local development and catastrophic in
 * production: every verification and password-reset email would be sent with a
 * link to `http://localhost:3000`, which resolves to the recipient's own
 * machine and is therefore dead for everyone who receives it. That failed
 * silently — the emails send, they just cannot be acted on.
 *
 * So the default only applies outside production, and a production boot without
 * it refuses to start.
 */
const resolvedSchema = envSchema
    .superRefine((cfg, ctx) => {
        if (cfg.NODE_ENV === 'production' && !cfg.PUBLIC_APP_URL) {
            ctx.addIssue({
                code: 'custom',
                path: ['PUBLIC_APP_URL'],
                message:
                    'PUBLIC_APP_URL must be set in production — emailed verification and ' +
                    'password-reset links are built from it, and would otherwise point at ' +
                    'localhost and be unusable by whoever receives them.',
            });
        }
    })
    .transform((cfg) => ({
        ...cfg,
        PUBLIC_APP_URL: cfg.PUBLIC_APP_URL ?? 'http://localhost:3000',
    }));

// This will throw at startup if validation fails — intentional
export const env = resolvedSchema.parse(process.env);
export type Env = z.infer<typeof resolvedSchema>;

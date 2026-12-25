import { FastifyInstance, FastifyReply } from 'fastify';
import { authGuard } from '../../core/middleware/auth.middleware.js';
import { AppError } from '../../core/errors/app-errors.js';
import { AuthService } from './auth.service.js';
import { assertSignupAllowed, recordSignup } from './login-guard.js';
import {
  accountOrIpKey, addressCeiling, emailKey, refreshKey,
} from '../../core/security/rate-limit-key.js';
import {
  verifiedPage,
  invalidTokenPage,
  resetPasswordFormPage,
  passwordResetDonePage,
} from './emails/pages.js';
import {
  signUpSchema,
  loginSchema,
  refreshSchema,
  deleteAccountSchema,
  emailOnlySchema,
  confirmTokenSchema,
  resetPasswordSchema,
  changePasswordSchema,
  changeEmailSchema,
  logoutSchema,
  registerDeviceSchema,
  sessionIdParamSchema,
} from './auth.schema.js';

const service = new AuthService();

/**
 * Prepares a reply to render one of the self-contained HTML pages.
 *
 * Helmet's default policy blocks inline styles, and these pages are styled
 * entirely with inline attributes. They load nothing external and run no
 * scripts, so the policy below allows exactly what they need and nothing more.
 */
function htmlReply(reply: FastifyReply) {
  return reply
    .type('text/html; charset=utf-8')
    .header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    );
}

/** The token from an emailed link. A repeated `?token=` arrives as a list. */
function queryToken(query: unknown): string | undefined {
  const { token } = query as { token?: unknown };
  return typeof token === 'string' ? token : undefined;
}

/**
 * Credential endpoints are brute-force targets, so they get a far tighter budget
 * than the global 100/min. Keyed on IP plus submitted email, so one attacker
 * cannot burn through a shared-NAT IP's allowance for everyone behind it, and
 * cannot sidestep the limit by rotating the email either.
 */
const credentialRateLimit = {
  config: {
    rateLimit: {
      max: 5,
      timeWindow: '15 minutes',
      // After the body is parsed. The key includes the email, and at the
      // default onRequest hook there is no body yet — so the email half was
      // always empty and every email from one address shared five attempts.
      hook: 'preHandler' as const,
      keyGenerator: (request: { ip: string; body?: unknown }) => {
        const email = (request.body as { email?: unknown } | undefined)?.email;
        return `${request.ip}:${emailKey(email)}`;
      },
    },
  },
};

/**
 * Per session, after the body is parsed. A phone needs one refresh per 15
 * minutes and presents a new token each time, so ten of the same one is a
 * client stuck in a loop or someone guessing.
 */
const refreshRateLimit = {
  config: {
    rateLimit: {
      max: 10, timeWindow: '15 minutes', hook: 'preHandler' as const, keyGenerator: refreshKey,
    },
  },
};

/**
 * Per address, across every email or token. High enough for a whole campus
 * behind one connection, low enough that guessing gets nowhere.
 */
const REFRESH_CEILING = 1000;
const CREDENTIAL_CEILING = 300;

export async function authRoutes(app: FastifyInstance) {
  const credentialCeiling = addressCeiling(app, 'credentials', CREDENTIAL_CEILING);
  const credentialLimits = { ...credentialRateLimit, preHandler: credentialCeiling };
  const refreshLimits = {
    ...refreshRateLimit,
    preHandler: addressCeiling(app, 'refresh', REFRESH_CEILING),
  };

  // POST /auth/signup — public
  app.post('/signup', credentialLimits, async (request, reply) => {
    const body = signUpSchema.parse(request.body);
    // The route limit is per address + email, so a fresh email each time
    // walked straight past it. This caps accounts per address.
    await assertSignupAllowed(request.ip);
    await recordSignup(request.ip);
    const result = await service.signUp(body);
    return reply.status(201).send(result);
  });

  // POST /auth/login — public
  app.post('/login', credentialLimits, async (request, reply) => {
    const body = loginSchema.parse(request.body);
    const result = await service.login(
      body.email,
      body.password,
      body.device_label,
      request.ip,
    );
    return reply.send(result);
  });

  // POST /auth/refresh — public
  app.post('/refresh', refreshLimits, async (request, reply) => {
    const body = refreshSchema.parse(request.body);
    const result = await service.refresh(body.refresh_token);
    return reply.send(result);
  });

  // POST /auth/logout — protected. Ends only this device's session.
  app.post('/logout', { preHandler: [authGuard] }, async (request, reply) => {
    const body = logoutSchema.parse(request.body ?? {});
    await service.logout(request.userId, body.refresh_token, body.fcm_token);
    return reply.status(204).send();
  });

  // POST /auth/logout-all — protected. Ends every session, everywhere.
  app.post('/logout-all', { preHandler: [authGuard] }, async (request, reply) => {
    await service.logoutAll(request.userId);
    return reply.status(204).send();
  });

  // GET /auth/sessions — protected. Backs a "signed in devices" screen.
  app.get('/sessions', { preHandler: [authGuard] }, async (request, reply) => {
    const token = (request.query as { refresh_token?: string }).refresh_token;
    const sessions = await service.listSessions(request.userId, token);
    return reply.send({ sessions });
  });

  // DELETE /auth/sessions/:sessionId — protected. Sign out one other device.
  app.delete('/sessions/:sessionId', {
    preHandler: [authGuard],
  }, async (request, reply) => {
    const { sessionId } = sessionIdParamSchema.parse(request.params);
    await service.revokeSession(request.userId, sessionId);
    return reply.status(204).send();
  });

  // POST /auth/devices — protected. Registers this device for push.
  app.post('/devices', { preHandler: [authGuard] }, async (request, reply) => {
    const body = registerDeviceSchema.parse(request.body);
    await service.registerDevice(
      request.userId, body.fcm_token, body.platform, request.sessionId,
    );
    return reply.status(204).send();
  });

  // POST /auth/delete — protected, and re-authenticates
  app.post('/delete', {
    preHandler: [authGuard],
    // Re-checks the password, so it gets the credential endpoints' budget.
    config: { rateLimit: { max: 5, timeWindow: '15 minutes', keyGenerator: accountOrIpKey } },
  }, async (request, reply) => {
    const body = deleteAccountSchema.parse(request.body);
    await service.deleteAccount(request.userId, body.password, request.ip);
    return reply.status(204).send();
  });

  // GET /auth/me — protected
  app.get('/me', { preHandler: [authGuard] }, async (request, reply) => {
    const user = await service.getMe(request.userId);
    return reply.send({ user });
  });

  // ── Email verification ──

  // Re-send the link. Protected: only the account holder can trigger mail to
  // their own address, so this cannot be used to spam someone else's inbox.
  app.post('/verify-email/request', {
    preHandler: [authGuard],
    config: { rateLimit: { max: 3, timeWindow: '15 minutes', keyGenerator: accountOrIpKey } },
  }, async (request, reply) => {
    const result = await service.requestEmailVerification(request.userId);
    return reply.send(result);
  });

  // Public: the token itself is the credential, and the user may be following
  // the link on a device where they are not signed in.
  app.post('/verify-email/confirm', {
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
  }, async (request, reply) => {
    const body = confirmTokenSchema.parse(request.body);
    const result = await service.confirmEmailVerification(body.token);
    return reply.send(result);
  });

  // Browser entry point — this is what the emailed link points at.
  //
  // Verification completes here rather than handing off to the app, because an
  // email link has to work wherever it is opened: desktop webmail, an in-app
  // browser, or a phone that does not have SyncUp installed.
  app.get('/verify-email', {
    config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
  }, async (request, reply) => {
    const token = queryToken(request.query);
    htmlReply(reply);

    if (!token) return reply.status(400).send(invalidTokenPage('verification'));

    try {
      await service.confirmEmailVerification(token);
      return reply.send(verifiedPage());
    } catch (err) {
      // A token already spent usually means the user tapped the link twice.
      if (err instanceof AppError && err.code === 'INVALID_TOKEN') {
        return reply.status(400).send(invalidTokenPage('verification'));
      }
      throw err;
    }
  });

  // ── Password reset ──

  // Always 202, regardless of whether the address is registered — a different
  // response for unknown emails would make this an account-existence oracle.
  app.post('/forgot-password', credentialLimits, async (request, reply) => {
    const body = emailOnlySchema.parse(request.body);
    await service.forgotPassword(body.email);
    return reply.status(202).send({
      message: 'If that email is registered, a reset link is on its way.',
    });
  });

  app.post('/reset-password', {
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
  }, async (request, reply) => {
    const body = resetPasswordSchema.parse(request.body);
    await service.resetPassword(body.token, body.password);
    return reply.status(204).send();
  });

  // Browser entry point for the emailed reset link — renders the form.
  // The token is not consumed here, only when the form is submitted.
  app.get('/reset-password', {
    config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
  }, async (request, reply) => {
    const token = queryToken(request.query);
    htmlReply(reply);

    if (!token) return reply.status(400).send(invalidTokenPage('reset'));
    return reply.send(resetPasswordFormPage(token));
  });

  // Submission target for the form above. Accepts urlencoded rather than JSON,
  // since it is a plain browser form post.
  app.post('/reset-password/web', {
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
  }, async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, string>;
    const { token, password, confirm } = body;
    htmlReply(reply);

    if (!token) return reply.status(400).send(invalidTokenPage('reset'));

    // Re-render the form with the problem rather than dumping a JSON error at
    // someone who is sitting in a browser.
    const reject = (message: string) =>
      reply.status(400).send(resetPasswordFormPage(token, message));

    if (!password || password.length < 8) {
      return reject('Password must be at least 8 characters.');
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return reject('Password must be at most 72 bytes.');
    }
    if (password !== confirm) {
      return reject('Those passwords do not match.');
    }

    try {
      await service.resetPassword(token, password);
      return reply.send(passwordResetDonePage());
    } catch (err) {
      if (err instanceof AppError) {
        return err.code === 'INVALID_TOKEN'
          ? reply.status(400).send(invalidTokenPage('reset'))
          : reject(err.message);
      }
      throw err;
    }
  });

  // POST /auth/change-password — protected
  app.post('/change-password', {
    preHandler: [authGuard],
    config: { rateLimit: { max: 5, timeWindow: '15 minutes', keyGenerator: accountOrIpKey } },
  }, async (request, reply) => {
    const body = changePasswordSchema.parse(request.body);
    await service.changePassword(
      request.userId,
      body.current_password,
      body.new_password,
      request.ip,
      request.sessionId,
    );
    return reply.status(204).send();
  });

  // POST /auth/change-email — protected. The password is re-checked, and the
  // new address starts unverified with a confirmation link sent to it.
  app.post('/change-email', {
    preHandler: [authGuard],
    config: { rateLimit: { max: 5, timeWindow: '15 minutes', keyGenerator: accountOrIpKey } },
  }, async (request, reply) => {
    const body = changeEmailSchema.parse(request.body);
    const user = await service.changeEmail(
      request.userId,
      body.new_email,
      body.password,
      request.ip,
    );
    return reply.send(user);
  });
}

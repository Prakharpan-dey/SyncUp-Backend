import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const { userDevices } = await import('../../src/core/db/schema/index.js');
const { verifyAccessToken, signAccessToken } = await import('../../src/core/utils/token.js');
const { AuthService } = await import('../../src/modules/auth/auth.service.js');

const USER = '11111111-0000-4000-8000-000000000001';
const SESSION = '22222222-0000-4000-8000-000000000002';
const devicesDropped = () =>
  dbMock.trace.some((c) => c.method === 'delete' && c.args[0] === userDevices);

beforeEach(() => dbMock.reset());

/** A signed-out phone went on receiving the account's notifications. */
describe('notifications end with the session', () => {
  it('records the session in the access token', () => {
    expect(verifyAccessToken(signAccessToken(USER, SESSION))).toMatchObject({ sub: USER, sid: SESSION });
    expect(verifyAccessToken(signAccessToken(USER)).sid).toBeUndefined();
  });

  it('drops the device when its session is revoked', async () => {
    dbMock.queueMany([{ id: USER }], [{ id: 'token-row' }]);
    await new AuthService().revokeSession(USER, SESSION);
    expect(devicesDropped()).toBe(true);
  });

  it('touches no device when there was no such session', async () => {
    dbMock.queueMany([{ id: USER }], []);
    await expect(new AuthService().revokeSession(USER, SESSION)).rejects.toMatchObject({ statusCode: 404 });
    expect(devicesDropped()).toBe(false);
  });

  it('refuses to register a device for a session that has ended', async () => {
    dbMock.queueMany([{ id: USER }], []);
    await expect(new AuthService().registerDevice(USER, 'fcm', 'android', SESSION))
      .rejects.toMatchObject({ statusCode: 401 });
    expect(dbMock.called('insert')).toBe(false);
  });
});

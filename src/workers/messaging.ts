import type { Messaging } from 'firebase-admin/messaging';
import { describeError } from '../core/errors/describe-error.js';

/**
 * Firebase Admin, loaded once and only if credentials exist.
 *
 * Import is dynamic so the worker runs fine without Firebase configured — the
 * notification row is still written, it simply is not pushed.
 */
let messagingPromise: Promise<Messaging | null> | null = null;

export function getMessaging(): Promise<Messaging | null> {
  messagingPromise ??= (async () => {
    if (!process.env.GOOGLE_APPLICATION_CREDENTIALS && !process.env.FIREBASE_SERVICE_ACCOUNT) {
      return null;
    }
    try {
      const { applicationDefault, cert, getApps, initializeApp } = await import('firebase-admin/app');
      const messaging = await import('firebase-admin/messaging');
      if (getApps().length === 0) {
        initializeApp({
          credential: process.env.FIREBASE_SERVICE_ACCOUNT
            ? cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
            : applicationDefault(),
        });
      }
      return messaging.getMessaging();
    } catch (err) {
      console.error('[NotificationWorker] Firebase init failed:', describeError(err));
      return null;
    }
  })();
  return messagingPromise;
}


import { createECDH, randomBytes } from 'node:crypto';

/** Par VAPID só dos testes. */
export const TEST_VAPID = (() => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    VAPID_PUBLIC_KEY: ecdh.getPublicKey('base64url'),
    // A chave pode começar com zeros, que o Node corta.
    VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()])
      .subarray(-32)
      .toString('base64url'),
    VAPID_SUBJECT: 'https://app.exemplo.com',
  };
})();

export interface TestDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Um aparelho, como `PushSubscription.toJSON()` o descreve. */
export function makeDevice(
  endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString('hex')}`,
): TestDevice {
  const ecdh = createECDH('prime256v1');
  return {
    endpoint,
    keys: { p256dh: ecdh.generateKeys('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

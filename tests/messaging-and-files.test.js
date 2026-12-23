import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

// Configure before the modules read the environment.
const received = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    received.push({ body, signature: req.headers['x-homecare-signature'] });
    res.statusCode = body.includes('"fail"') ? 500 : 200;
    res.end();
  });
});
await new Promise((r) => server.listen(0, r));
process.env.NODE_ENV = 'test';
process.env.OTP_SMS_PROVIDER = 'webhook';
process.env.OTP_EMAIL_PROVIDER = 'none';
process.env.OTP_WEBHOOK_URL = `http://127.0.0.1:${server.address().port}/otp`;
process.env.OTP_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.FILE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

const { sendOtp, otpMessage } = await import('../src/services/messagingService.js');
const { encryptBlob, decryptBlob } = await import('../src/routes/files.js');

test.after(() => server.close());

test('SMS code is posted to the webhook with a valid signature', async () => {
  await sendOtp({ channel: 'SMS', target: '+919000000011', code: '123456', purpose: 'LOGIN' });
  const { body, signature } = received.at(-1);
  const json = JSON.parse(body);
  assert.equal(json.to, '+919000000011');
  assert.equal(json.code, '123456');
  assert.match(json.text, /123456 is your Clinician India code to sign in/);
  assert.equal(signature, crypto.createHmac('sha256', 'test-webhook-secret').update(body).digest('hex'));
});

test('unconfigured channel and provider failure return 503 errors', async () => {
  await assert.rejects(sendOtp({ channel: 'EMAIL', target: 'a@b.test', code: '1', purpose: 'LOGIN' }), (e) => e.status === 503 && e.code === 'OTP_DELIVERY_UNAVAILABLE');
  await assert.rejects(sendOtp({ channel: 'SMS', target: 'fail', code: '1', purpose: 'LOGIN' }), (e) => e.status === 503 && e.code === 'OTP_DELIVERY_FAILED');
});

test('message never contains anything but the code and purpose', () => {
  assert.doesNotMatch(otpMessage('654321', 'PASSWORD_RESET'), /patient|diagnosis/i);
});

test('files are encrypted at rest and round-trip', () => {
  const plain = Buffer.from('%PDF-1.7 lab report for HC-000001');
  const stored = encryptBlob(plain);
  assert.equal(stored.subarray(0, 4).toString(), 'HCE1');
  assert.ok(!stored.includes(Buffer.from('HC-000001')), 'plaintext must not appear on disk');
  assert.deepEqual(decryptBlob(stored), plain);
});

test('tampered ciphertext is rejected; legacy plaintext is served as-is', () => {
  const stored = encryptBlob(Buffer.from('secret'));
  stored[stored.length - 1] ^= 1;
  assert.throws(() => decryptBlob(stored));
  const legacy = Buffer.from('%PDF old file');
  assert.deepEqual(decryptBlob(legacy), legacy);
});

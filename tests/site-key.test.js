import test from 'node:test';
import assert from 'node:assert/strict';

process.env.WEBSITE_SERVER_KEY = 'k'.repeat(32);
const { isTrustedSiteRequest } = await import('../src/middleware/common.js');
const req = (method, key) => ({ method, get: (h) => (h === 'x-site-key' ? key : undefined) });

test('website server key skips the API rate limit only for GETs with the exact key', () => {
  assert.equal(isTrustedSiteRequest(req('GET', 'k'.repeat(32))), true);
  assert.equal(isTrustedSiteRequest(req('GET', 'k'.repeat(31))), false);
  assert.equal(isTrustedSiteRequest(req('GET', 'x'.repeat(32))), false);
  assert.equal(isTrustedSiteRequest(req('GET', undefined)), false);
  assert.equal(isTrustedSiteRequest(req('POST', 'k'.repeat(32))), false);
});

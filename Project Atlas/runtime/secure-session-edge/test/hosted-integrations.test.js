import assert from 'node:assert/strict';
import test from 'node:test';
import { createGateways } from '../hosted/gateways.mjs';

test('disabled providers require no configuration or secret reads', async () => {
  const readSecret = async () => assert.fail('A disabled provider requested a secret');
  assert.deepEqual(await createGateways({ integrations: { s3Enabled: false, aiEnabled: false } }, readSecret), { storageGateway: null, aiGateway: null });
  await assert.rejects(createGateways({ integrations: { s3Enabled: 'false', aiEnabled: false } }, readSecret), /integration flags/);
  await assert.rejects(createGateways({}, readSecret), /S3 configuration/);
});

test('mixed integration modes read only the enabled provider credential', async () => {
  const ai = await createGateways({
    integrations: { s3Enabled: false },
    ai: { endpoint: 'https://example.invalid/extract' },
  }, async (name) => {
    assert.equal(name, 'ai-gateway-token');
    return 'fixture-token';
  });
  assert.equal(ai.storageGateway, null);
  assert.equal(typeof ai.aiGateway.extract, 'function');
  await assert.rejects(createGateways({
    integrations: { aiEnabled: false },
    storageBucket: 'atlas-mos140c-acceptance-fixture',
    storageRegion: 'us-east-1'
  }, async (name) => {
    assert.equal(name, 's3-credentials-json');
    return '{}';
  }), /S3 credentials/);
});

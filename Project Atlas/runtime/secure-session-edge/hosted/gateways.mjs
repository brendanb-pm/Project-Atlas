import { createHash } from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { AiProviderFailure } from '../src/ai-processing.js';
import { secret } from './config.mjs';

async function bounded(stream, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > limit) throw new Error('Provider response exceeded configured limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

export async function createGateways(settings, readSecret = secret) {
  const { s3Enabled = true, aiEnabled = true } = settings.integrations ?? {};
  if (typeof s3Enabled !== 'boolean' || typeof aiEnabled !== 'boolean') throw new Error('Invalid integration flags.');
  return {
    storageGateway: s3Enabled ? await createStorageGateway(settings, readSecret) : null,
    aiGateway: aiEnabled ? await createAiGateway(settings, readSecret) : null
  };
}

async function createStorageGateway(settings, readSecret) {
  if (!settings.storageBucket?.startsWith('atlas-mos140c-acceptance-') || !settings.storageRegion) {
    throw new Error('Dedicated S3 configuration is required');
  }
  const credentials = JSON.parse(await readSecret('s3-credentials-json'));
  if (![credentials?.accessKeyId, credentials?.secretAccessKey].every((value) => typeof value === 'string' && value.trim())) {
    throw new Error('S3 credentials are invalid.');
  }
  const s3 = new S3Client({
    region: settings.storageRegion,
    credentials
  });
  function object(bucket, key) {
    if (bucket !== settings.storageBucket || !/^[a-f0-9]{20}\/ATTACH-[a-f0-9-]{36}$/i.test(key)) {
      throw new Error('Storage reference outside acceptance scope');
    }
    return { Bucket: bucket, Key: key };
  }
  return {
    putObject: ({ bucket, key, body, contentType, checksumSha256 }) => s3.send(new PutObjectCommand({
      ...object(bucket, key), Body: body, ContentType: contentType,
      ChecksumSHA256: Buffer.from(checksumSha256, 'hex').toString('base64')
    }), { abortSignal: AbortSignal.timeout(20_000) }),
    async getObject({ bucket, key }) {
      const result = await s3.send(new GetObjectCommand(object(bucket, key)), { abortSignal: AbortSignal.timeout(20_000) });
      const body = await bounded(result.Body, 50 * 1024 * 1024);
      return { body, mediaType: result.ContentType, checksumSha256: createHash('sha256').update(body).digest('hex') };
    },
    deleteObject: ({ bucket, key }) => s3.send(new DeleteObjectCommand(object(bucket, key)), {
      abortSignal: AbortSignal.timeout(20_000)
    })
  };
}

async function createAiGateway(settings, readSecret) {
  const endpoint = new URL(settings.ai.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error('AI gateway endpoint is invalid.');
  const token = await readSecret('ai-gateway-token');
  return {
    async extract(request) {
      try {
        const body = JSON.stringify({ ...request, evidence: request.evidence.map(({ body, ...item }) =>
          body ? { ...item, bodyBase64: Buffer.from(body).toString('base64') } : item) });
        if (Buffer.byteLength(body) > 10 * 1024 * 1024) throw new AiProviderFailure('EVIDENCE_TOO_LARGE');
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body
        });
        if (!response.ok) throw new AiProviderFailure('PROVIDER_UNAVAILABLE', { retryable: response.status >= 500 || response.status === 429 });
        return JSON.parse((await bounded(response.body, 1024 * 1024)).toString('utf8'));
      } catch (error) {
        if (error instanceof AiProviderFailure) throw error;
        throw new AiProviderFailure('PROVIDER_UNAVAILABLE', { retryable: true });
      }
    }
  };
}

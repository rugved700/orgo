import { Files } from 'files-sdk';
import { neon } from 'files-sdk/neon';
import { env } from './env.js';

export const isObjectStorageConfigured = (): boolean =>
  Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && env.awsEndpointUrlS3);

let _files: Files | null = null;

export function getFilesClient(): Files {
  if (!isObjectStorageConfigured()) {
    throw new Error('Neon Object Storage is not configured (missing AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_ENDPOINT_URL_S3)');
  }
  if (!_files) {
    _files = new Files({ adapter: neon({ bucket: env.s3Bucket }) });
  }
  return _files;
}

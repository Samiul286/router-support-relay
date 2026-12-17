import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  BASE_DOMAIN: z.string().min(3).default('support.yourdomain.com'),
  RELAY_PUBLIC_URL: z.string().url().default('https://relay.yourdomain.com'),
  API_SECRET: z.string().min(16, 'API_SECRET must be at least 16 characters'),
  HMAC_SECRET: z.string().min(16, 'HMAC_SECRET must be at least 16 characters'),
  CODE_TTL_MINUTES: z.coerce.number().int().positive().default(10),
  DEFAULT_SESSION_MINUTES: z.coerce.number().int().positive().default(30),
  MAX_BODY_SIZE_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
  PROXY_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  ANDROID_APP_SHA256_FINGERPRINT: z.string().default(''),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

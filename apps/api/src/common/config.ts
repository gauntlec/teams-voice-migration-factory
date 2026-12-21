import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  ACCESS_TOKEN_TTL: z.coerce.number().default(900),
  REFRESH_TOKEN_TTL: z.coerce.number().default(60 * 60 * 24 * 30),
  DATA_ENCRYPTION_KEY: z.string().min(1),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  // Empty => host-only cookie (correct when the app is reached by bare IP).
  COOKIE_DOMAIN: z.string().default(''),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  TOTP_ISSUER: z.string().default('Voxshift'),
  // Security keys (docs/SECURITY.md, "Security keys and recovery codes"). Empty (the normal choice): a key belongs to the host name of the
  // web address it was registered at. Set it to a parent name (for example voxshift.io for www.voxshift.io) only if the web address may later
  // move to another name under it and the keys should keep working there. Ignored unless the web address is that name or under it.
  WEBAUTHN_RP_ID: z.string().trim().toLowerCase().default(''),
  // Local-disk root for generated/stored per-tenant files (Deployment change
  // documents today; Site Data/Discovery/Design & Build/Service
  // Handover are future producers). Mounted as a Docker volume in
  // production - see docker-compose.yml / deploy/dockge/compose.yaml.
  FILES_DIR: z.string().default('/data/files'),
  // Incidents by email (docs/INTAKE.md). Both empty = off. The address replies and new incidents are sent to, and the secret the mail forwarder
  // presents when it posts a message to /api/public/inbound-email.
  INBOUND_EMAIL_ADDRESS: z.string().default(''),
  INBOUND_EMAIL_SECRET: z.string().default(''),
});

export type AppConfig = z.infer<typeof schema> & { REFRESH_COOKIE: string };

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(): AppConfig {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error('Invalid environment:', parsed.error.flatten().fieldErrors);
    throw new Error('Invalid environment configuration');
  }
  return { ...parsed.data, REFRESH_COOKIE: 'tvmf_rt' };
}

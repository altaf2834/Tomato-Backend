import { z } from 'zod';

export const env = z.object({
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default('openai/gpt-oss-120b'),
  ADMIN_EMAIL: z.string().email().optional(),
  ADMIN_PASSWORD: z.string().min(8).optional(),
  ENABLE_EVAL: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
}).parse(process.env);

import bcrypt from 'bcryptjs';
import { env } from '../config/env';
import { pool } from './pool';

// Admins cannot self-register; one is created from ADMIN_EMAIL / ADMIN_PASSWORD at startup.
export async function ensureAdmin() {
  if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) return;
  await pool.query(
    `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'admin')
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [env.ADMIN_EMAIL.toLowerCase(), await bcrypt.hash(env.ADMIN_PASSWORD, 10)]);
  console.log('Admin account ready');
}

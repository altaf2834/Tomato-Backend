import bcrypt from 'bcryptjs';
import { pool, withTransaction } from '../../db/pool';
import { AppError } from '../../lib/errors';
import { Role, signToken } from '../../middleware/auth';

type NewUser =
  | { role: 'customer' | 'rider'; email: string; password: string }
  | { role: 'restaurant'; email: string; password: string; lat: number; lng: number };

export async function register(input: NewUser) {
  const hash = await bcrypt.hash(input.password, 10);
  const id = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [input.email, hash, input.role],
    );
    if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
    if (input.role === 'rider') await db.query('INSERT INTO riders (id) VALUES ($1)', [rows[0].id]);
    if (input.role === 'restaurant') {
      await db.query('INSERT INTO restaurants VALUES ($1, $2, $3)', [rows[0].id, input.lat, input.lng]);
    }
    return rows[0].id as string;
  });
  return { id, token: signToken(id, input.role) };
}

export async function login(email: string, password: string) {
  const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email = $1', [email]);
  const user = rows[0];
  if (!user?.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  }
  return { id: user.id as string, token: signToken(user.id, user.role as Role) };
}

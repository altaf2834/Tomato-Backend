import { Router } from 'express';
import { z } from 'zod';
import { loginLimiter, registerLimiter } from '../../middleware/rateLimit';
import { login, register } from './auth.service';

const credentials = { email: z.string().email().toLowerCase(), password: z.string().min(8).max(72) };
const location = { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) };

// Admin is deliberately not offered: nobody can self-register as one.
const registerSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), ...credentials }),
  z.object({ role: z.literal('rider'), ...credentials }),
  z.object({ role: z.literal('restaurant'), ...credentials, ...location }),
]);

export const authRouter = Router();

authRouter.post('/register', registerLimiter, async (req, res, next) => {
  try {
    res.status(201).json(await register(registerSchema.parse(req.body)));
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = z.object(credentials).parse(req.body);
    res.json(await login(email, password));
  } catch (err) {
    next(err);
  }
});

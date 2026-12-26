import { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from '../lib/errors';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export const signToken = (id: string, role: Role) =>
  jwt.sign({ role }, env.JWT_SECRET, { subject: id, expiresIn: '1d' });

export const requireRole = (...roles: Role[]): RequestHandler => (req, res, next) => {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token ?? '', env.JWT_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid token'));
  }
  if (!roles.includes(payload.role)) return next(new AppError(403, 'FORBIDDEN', 'Not allowed for this role'));
  res.locals.user = { id: payload.sub as string, role: payload.role as Role };
  next();
};

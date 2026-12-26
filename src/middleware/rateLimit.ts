import { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { AppError } from '../lib/errors';

// Fixed-window limits kept in memory (one instance). Keys are per user where possible so one noisy
// client cannot throttle another; the limits sit far above what a normal client needs.
const make = (limit: number, key: (req: Request, res: Response) => string) =>
  rateLimit({
    windowMs: 60_000, limit, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator: (req, res) => key(req as Request, res as Response),
    handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down')),
  });

export const loginLimiter = make(10, (req) => `${req.ip}:${String(req.body?.email ?? '').toLowerCase()}`); // brute force
export const registerLimiter = make(100, (req) => req.ip ?? 'unknown');
export const orderLimiter = make(120, (_req, res) => res.locals.user.id);
export const supportLimiter = make(30, (_req, res) => res.locals.user.id); // each call costs an LLM request

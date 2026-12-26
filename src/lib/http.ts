import { RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from './errors';

export const h = (fn: (req: any, res: any) => Promise<unknown>): RequestHandler => (req, res, next) => {
  fn(req, res).catch(next);
};
export const uuid = (v: unknown): string => {
  const r = z.string().uuid().safeParse(v);
  if (!r.success) throw new AppError(404, 'NOT_FOUND', 'Resource not found');
  return r.data;
};

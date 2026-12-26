import { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors';

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  let e: AppError;
  if (err instanceof AppError) e = err;
  else if (err instanceof ZodError) e = new AppError(400, 'VALIDATION_ERROR', 'Invalid input', err.issues);
  else if (err.type === 'entity.parse.failed') e = new AppError(400, 'INVALID_JSON', 'Malformed JSON');
  else {
    console.error(err);
    e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  res.status(e.status).json({ error: { code: e.code, message: e.message, details: e.details } });
};

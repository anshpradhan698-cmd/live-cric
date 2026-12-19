import type { NextFunction, Request, Response } from 'express';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, message: string, code = 'error', details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function notFound(message = 'Not found'): ApiError {
  return new ApiError(404, message, 'not_found');
}

export function unauthorized(message = 'Authentication required'): ApiError {
  return new ApiError(401, message, 'unauthorized');
}

export function forbidden(message = 'Forbidden'): ApiError {
  return new ApiError(403, message, 'forbidden');
}

export function badRequest(message: string, details?: unknown): ApiError {
  return new ApiError(400, message, 'bad_request', details);
}

export function conflict(message: string, code = 'conflict'): ApiError {
  return new ApiError(409, message, code);
}

export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) return;
  if (error instanceof ApiError) {
    res.status(error.status).json({ error: error.message, code: error.code, details: error.details });
    return;
  }
  const message = error instanceof Error ? error.message : 'Unexpected server error';
  if (message.includes('UNIQUE constraint') || message.includes('duplicate key')) {
    res.status(409).json({ error: 'Resource already exists', code: 'conflict' });
    return;
  }
  console.error('[error]', req.method, req.path, message);
  res.status(500).json({ error: 'Unexpected server error', code: 'internal_error' });
}

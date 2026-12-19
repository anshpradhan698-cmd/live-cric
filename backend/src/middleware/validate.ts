import type { Request, Response, NextFunction } from 'express';
import type { ZodTypeAny } from 'zod';
import { ApiError } from './errors';

type Part = 'body' | 'params' | 'query';

/** Validate and replace request input with the parsed, coerced result. */
export function validate(schemas: Partial<Record<Part, ZodTypeAny>>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      for (const part of ['body', 'params', 'query'] as Part[]) {
        const schema = schemas[part];
        if (!schema) continue;
        const result = schema.safeParse(part === 'body' ? req.body ?? {} : (req as any)[part] ?? {});
        if (!result.success) {
          const issues = result.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          }));
          throw new ApiError(400, 'Validation failed', 'validation_failed', issues);
        }
        if (part === 'body') req.body = result.data;
        else (req as any)[part] = result.data;
        // `req.query` / `req.params` are getters in Express 5 for some versions.
        if (part === 'query') {
          Object.defineProperty(req, 'parsedQuery', { value: result.data, configurable: true });
        }
        if (part === 'params') {
          Object.defineProperty(req, 'parsedParams', { value: result.data, configurable: true });
        }
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function parsedParams<T>(req: Request): T {
  return ((req as any).parsedParams ?? req.params) as T;
}

export function parsedQuery<T>(req: Request): T {
  return ((req as any).parsedQuery ?? req.query) as T;
}

// Standard response envelope (brief section 3). Every JSON body uses this shape.
export interface Meta {
  service: string;
  request_id: string;
}

export interface SuccessBody<T> {
  success: true;
  data: T;
  meta: Meta;
}

export interface ErrorBody {
  success: false;
  error: { code: string; message: string; details: Record<string, unknown> };
  meta: Meta;
}

export function ok<T>(service: string, requestId: string, data: T): SuccessBody<T> {
  return { success: true, data, meta: { service, request_id: requestId } };
}

export function fail(
  service: string,
  requestId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): ErrorBody {
  return { success: false, error: { code, message, details }, meta: { service, request_id: requestId } };
}

/** A controlled, client-visible failure. Anything else becomes a sanitized 500. */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(statusCode: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const errors = {
  badRequest: (message: string, details: Record<string, unknown> = {}) =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
  unauthorized: (message = 'Authentication required.') => new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'Not allowed for this caller.') => new AppError(403, 'FORBIDDEN', message),
  notFound: (message = 'Resource not found.') => new AppError(404, 'NOT_FOUND', message),
  conflict: (code: string, message: string, details: Record<string, unknown> = {}) =>
    new AppError(409, code, message, details),
  unavailable: (code: string, message: string, details: Record<string, unknown> = {}) =>
    new AppError(503, code, message, details),
};

/** JSON schemas reused in OpenAPI documents. */
export const metaSchema = {
  type: 'object',
  required: ['service', 'request_id'],
  properties: { service: { type: 'string' }, request_id: { type: 'string', format: 'uuid' } },
} as const;

export const errorSchema = {
  type: 'object',
  required: ['success', 'error', 'meta'],
  properties: {
    success: { type: 'boolean', const: false },
    error: {
      type: 'object',
      required: ['code', 'message', 'details'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: { type: 'object', additionalProperties: true },
      },
    },
    meta: metaSchema,
  },
} as const;

/** A documented 200 whose body is raw octets (chunk or file bytes), not a JSON envelope. */
export function binarySchema(description: string): object {
  return { description, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
}

export function successSchema(data: object): object {
  return {
    type: 'object',
    required: ['success', 'data', 'meta'],
    properties: { success: { type: 'boolean', const: true }, data, meta: metaSchema },
  };
}

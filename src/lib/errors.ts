/**
 * Application error mapped to the §3.1 error envelope:
 * { error: { code, message, details } }
 */
export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const errors = {
  notFound: (resource: string, id?: string) =>
    new AppError('not_found', `${resource} not found`, 404, id ? { id } : undefined),
  forbidden: (message = 'Insufficient permissions') => new AppError('insufficient_role', message, 403),
  unauthorized: (message = 'Authentication required') => new AppError('unauthorized', message, 401),
  conflict: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(code, message, 409, details),
  badRequest: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(code, message, 400, details),
  internal: (message = 'Internal server error') => new AppError('internal_error', message, 500),
}

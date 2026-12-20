export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(
    message: string,
    {
      status,
      code,
      cause,
    }: {
      status: number;
      code: string;
      cause?: unknown;
    },
  ) {
    super(message, { cause });
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}

export class InputError extends AppError {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, { status: 400, code: "INVALID_INPUT", ...options });
  }
}

export class AuthenticationError extends AppError {
  constructor(message = "Authentication is required.", options: { cause?: unknown } = {}) {
    super(message, { status: 401, code: "AUTHENTICATION_REQUIRED", ...options });
  }
}

export class AuthorizationError extends AppError {
  constructor(
    message = "You are not authorized to perform this action.",
    options: { cause?: unknown } = {},
  ) {
    super(message, { status: 403, code: "NOT_AUTHORIZED", ...options });
  }
}

export class NotFoundError extends AppError {
  constructor(message = "The requested item was not found.", options: { cause?: unknown } = {}) {
    super(message, { status: 404, code: "NOT_FOUND", ...options });
  }
}

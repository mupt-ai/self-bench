/**
 * A domain refusal with an explicit HTTP status. Routes catch `HttpError` (and `SyntaxError` /
 * `ZodError`) so unexpected database, storage, or upstream failures propagate as 500s.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** A client-visible 400 refusal: invalid selection, missing precondition, or unsupported combo. */
export class BadRequestError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = "BadRequestError";
  }
}

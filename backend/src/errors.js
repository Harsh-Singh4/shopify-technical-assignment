export class ApiError extends Error {
  constructor(status, code, message, details, cause) {
    super(message, { cause });
    Object.assign(this, { status, code, details });
  }
}

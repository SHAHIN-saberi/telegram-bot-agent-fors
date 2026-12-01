export class ApplicationError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'ApplicationError';
    this.code = code;
    this.status = status;
  }
}

export function fail(code, status = 400) {
  throw new ApplicationError(code, status);
}

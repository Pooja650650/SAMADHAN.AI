// Small helper so routes can throw `new HttpError(404, '...')` and the shared
// error handler turns it into a clean JSON response.
export class HttpError extends Error {
  constructor(status, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.details = details
  }
}

export const STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  APPROVAL_DENIED: 403,
  WEB_NOT_ALLOWED: 403,
  NOT_FOUND: 404,
  HOST_MISMATCH: 409,
  ORIGIN_MISMATCH: 409,
  FORM_ORIGIN_MISMATCH: 409,
  CAPTCHA_DETECTED: 422,
  MFA_REQUIRED: 422,
  APPROVAL_REQUIRED: 428,
  UNKNOWN_HOST_KEY: 424,
  HOST_KEY_MISMATCH: 424,
  ENGINE_UNAVAILABLE: 424,
  SUDO_UNAVAILABLE: 424,
  INTERNAL: 500,
  DEPLOY_FAILED: 500,
  SSH_AUTH_FAILED: 502,
  SSH_FAILED: 502,
  LOGIN_FAILED: 502,
  TIMEOUT: 504,
};

export class YError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'YError';
    this.code = Object.hasOwn(STATUS, code) ? code : 'INTERNAL';
    this.status = STATUS[this.code];
    this.details = details ?? {};
  }
}

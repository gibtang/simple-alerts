// next/navigation surface used by the ported route modules: redirect() and
// notFound() throw the same digests Next uses so the worker's dispatcher can
// turn them into real 30x/404 responses.

export const NEXT_REDIRECT_DIGEST = 'NEXT_REDIRECT';
export const NEXT_NOT_FOUND_DIGEST = 'NEXT_NOT_FOUND';

export class RedirectSignal extends Error {
  readonly digest = NEXT_REDIRECT_DIGEST;
  readonly location: string;
  readonly status: number;
  name = 'RedirectSignal';

  constructor(location: string, status = 307) {
    super(`NEXT_REDIRECT;${location};${status}`);
    this.location = location;
    this.status = status;
  }
}

export function redirect(location: string, status = 307): never {
  throw new RedirectSignal(location, status);
}

export class NotFoundSignal extends Error {
  readonly digest = NEXT_NOT_FOUND_DIGEST;
  name = 'NotFoundSignal';

  constructor() {
    super('NEXT_NOT_FOUND');
  }
}

export function notFound(): never {
  throw new NotFoundSignal();
}

export function isRedirectSignal(error: unknown): error is RedirectSignal {
  return error instanceof RedirectSignal;
}

export function isNotFoundSignal(error: unknown): error is NotFoundSignal {
  return error instanceof NotFoundSignal;
}

export function usePathname(): string {
  return typeof window === 'undefined' ? '' : window.location.pathname;
}

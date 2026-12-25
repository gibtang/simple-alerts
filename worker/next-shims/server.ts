// Minimal next/server replacement for the Hono worker: the shared helpers in
// src/server/http.ts build NextResponse.redirect/json results, and route
// handlers write cookies through response.cookies.set(). The shapes below
// keep those call sites unchanged while producing plain Response objects the
// worker can serve directly. Cookie serialization mirrors Next's (cookie-es):
// name=value; Path; Expires; HttpOnly; SameSite; Secure.

export interface ResponseCookieOptions {
  name: string;
  value: string;
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'strict' | 'lax' | 'none' | boolean;
}

function serializeCookie(options: ResponseCookieOptions): string {
  const { name, value, maxAge, domain, path, expires, httpOnly, sameSite, secure } = options;

  const parts = [`${name}=${value}`];
  if (maxAge !== undefined && !Number.isNaN(maxAge)) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  if (domain !== undefined) parts.push(`Domain=${domain}`);
  parts.push(`Path=${path ?? '/'}`);
  if (expires !== undefined) parts.push(`Expires=${expires.toUTCString()}`);
  if (httpOnly) parts.push('HttpOnly');
  if (sameSite !== undefined) {
    if (typeof sameSite === 'boolean') {
      parts.push(sameSite ? 'SameSite=Strict' : 'SameSite=Lax');
    } else {
      const capital = sameSite.charAt(0).toUpperCase() + sameSite.slice(1);
      parts.push(`SameSite=${capital}`);
    }
  }
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Set-Cookie values accumulated per NextResponse instance. */
const cookieValues = new WeakMap<object, string[]>();

export interface CookieStore {
  set(options: ResponseCookieOptions): void;
  set(name: string, value: string): void;
}

/** The Set-Cookie values accumulated on a NextResponse-shaped response. */
export function responseCookieValues(response: Response): string[] {
  return cookieValues.get(response) ?? [];
}

function attachCookieStore(response: NextResponse): CookieStore {
  const values = cookieValues.get(response) ?? [];
  cookieValues.set(response, values);
  return {
    set(...args: [ResponseCookieOptions] | [string, string]): void {
      if (args.length === 2) {
        values.push(serializeCookie({ name: args[0], value: args[1] }));
        return;
      }
      values.push(serializeCookie(args[0]));
    },
  };
}

export class NextResponse extends Response {
  declare cookies: CookieStore;

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    super(body, init);
    const store = attachCookieStore(this);
    Object.defineProperty(this, 'cookies', { value: store, enumerable: true });
  }

  static override json(body: unknown, init?: ResponseInit): NextResponse {
    return new NextResponse(JSON.stringify(body), {
      ...init,
      headers: { 'content-type': 'application/json', ...init?.headers },
    });
  }

  static override redirect(url: string | URL, init?: number | ResponseInit): NextResponse {
    const status = typeof init === 'number' ? init : (init?.status ?? 307);
    return new NextResponse(null, {
      status,
      headers: { location: url instanceof URL ? url.href : url },
    });
  }
}

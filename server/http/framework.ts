// A Fastify-compatible HTTP layer that runs on Cloudflare Workers (and in Node for tests).
//
// Fastify itself cannot run on Workers: Ajv and fast-json-stringify generate code at runtime,
// which Workers forbid, and it is built on Node's HTTP server. The API's 130 routes only use a
// small part of Fastify, so this module implements that part on top of the standard
// Request/Response objects: routes with JSON-schema validation, encapsulated scopes with hooks,
// content-type parsers, cookies, CORS, a per-IP rate limit, body limits, multipart uploads,
// an OpenAPI listing and `inject()` for tests.
import { Buffer } from 'node:buffer';
import { filterResponse, validate, type Schema } from './schema.js';

type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface RouteGenericInterface {
  Body?: unknown;
  Querystring?: unknown;
  Params?: unknown;
  Headers?: unknown;
  Reply?: unknown;
}

export interface RouteSchema {
  tags?: string[];
  summary?: string;
  description?: string;
  body?: Schema;
  querystring?: Schema;
  params?: Schema;
  headers?: Schema;
  response?: Record<number | string, Schema>;
  consumes?: string[];
  [key: string]: unknown;
}

export interface RouteShorthandOptions {
  schema?: RouteSchema;
  bodyLimit?: number;
  config?: {
    rateLimit?: { max: number; timeWindow: string | number } | false;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface Logger {
  info: (object: unknown, message?: string) => void;
  warn: (object: unknown, message?: string) => void;
  error: (object: unknown, message?: string) => void;
  debug: (object: unknown, message?: string) => void;
  trace: (object: unknown, message?: string) => void;
  fatal: (object: unknown, message?: string) => void;
  child: (bindings: Record<string, unknown>) => Logger;
}

export interface MultipartFile {
  filename: string;
  mimetype: string;
  encoding: string;
  fieldname: string;
  fields: Record<string, unknown>;
  file: { truncated: boolean };
  toBuffer: () => Promise<Buffer>;
}

export interface FastifyRequest<G extends RouteGenericInterface = RouteGenericInterface> {
  id: string;
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  query: G['Querystring'];
  params: G['Params'];
  body: G['Body'];
  cookies: Record<string, string | undefined>;
  ip: string;
  hostname: string;
  protocol: 'http' | 'https';
  log: Logger;
  raw: Request;
  file: () => Promise<MultipartFile | undefined>;
  routeOptions: { url: string; method: string; config: Record<string, unknown> };
}

export interface CookieOptions {
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean | 'auto';
  sameSite?: 'lax' | 'strict' | 'none' | boolean;
  signed?: boolean;
}

export interface FastifyReply {
  statusCode: number;
  sent: boolean;
  request: FastifyRequest;
  code: (status: number) => FastifyReply;
  status: (status: number) => FastifyReply;
  header: (name: string, value: string | number | string[]) => FastifyReply;
  headers: (values: Record<string, string | number>) => FastifyReply;
  getHeader: (name: string) => string | undefined;
  removeHeader: (name: string) => FastifyReply;
  type: (contentType: string) => FastifyReply;
  setCookie: (name: string, value: string, options?: CookieOptions) => FastifyReply;
  clearCookie: (name: string, options?: CookieOptions) => FastifyReply;
  redirect: (url: string, status?: number) => FastifyReply;
  send: (payload?: unknown) => FastifyReply;
}

type Handler<G extends RouteGenericInterface> = (
  this: FastifyInstance,
  request: FastifyRequest<G>,
  reply: FastifyReply,
) => unknown;
type Hook = (request: FastifyRequest, reply: FastifyReply) => unknown;
type HookName =
  'onRequest' | 'preParsing' | 'preValidation' | 'preHandler' | 'onSend' | 'onResponse';
type Parser = {
  parseAs: 'buffer' | 'string';
  parse: (
    request: FastifyRequest,
    body: Buffer | string,
    done: (error: Error | null, value?: unknown) => void,
  ) => void;
};
type ErrorHandler = (
  error: Error & { statusCode?: number },
  request: FastifyRequest,
  reply: FastifyReply,
) => unknown;

type RouteMethod = <G extends RouteGenericInterface = RouteGenericInterface>(
  path: string,
  optionsOrHandler: RouteShorthandOptions | Handler<G>,
  handler?: Handler<G>,
) => FastifyInstance;

export interface FastifyInstance {
  get: RouteMethod;
  post: RouteMethod;
  put: RouteMethod;
  patch: RouteMethod;
  delete: RouteMethod;
  register: (
    plugin: (instance: FastifyInstance, options: Record<string, unknown>) => unknown,
    options?: Record<string, unknown>,
  ) => Promise<void>;
  addHook: (name: HookName | 'onClose', hook: Hook | (() => unknown)) => FastifyInstance;
  addContentTypeParser: (
    contentType: string,
    options: { parseAs: 'buffer' | 'string' },
    parse: Parser['parse'],
  ) => FastifyInstance;
  setErrorHandler: (handler: ErrorHandler) => FastifyInstance;
  log: Logger;
}

export interface AppOptions {
  bodyLimit?: number;
  trustProxyHops?: number;
  allowedOrigins?: string[];
  rateLimit?: { max: number; timeWindowMs: number } | false;
  logger?: boolean;
  openapi?: { title: string; version: string };
}

interface Scope {
  parent: Scope | null;
  hooks: Map<HookName, Hook[]>;
  parsers: Map<string, Parser>;
}

interface Route {
  method: Method;
  path: string;
  segments: string[];
  options: RouteShorthandOptions;
  handler: Handler<RouteGenericInterface>;
  scope: Scope;
  instance: FastifyInstance;
}

export interface InjectOptions {
  method?: string;
  url: string;
  headers?: Record<string, string | undefined>;
  payload?: unknown;
  body?: unknown;
  query?: Record<string, string>;
  cookies?: Record<string, string>;
  remoteAddress?: string;
}

export interface InjectResponse {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: string;
  payload: string;
  rawPayload: Buffer;
  json: <T = any>() => T; // eslint-disable-line @typescript-eslint/no-explicit-any
  cookies: { name: string; value: string }[];
}

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code = 'FST_ERR',
  ) {
    super(message);
  }
}

function createLogger(enabled: boolean, bindings: Record<string, unknown> = {}): Logger {
  const write = (level: string) => (object: unknown, message?: string) => {
    if (!enabled) return;
    const detail =
      object instanceof Error
        ? { err: { message: object.message, stack: object.stack } }
        : typeof object === 'object' && object !== null
          ? redact(object as Record<string, unknown>)
          : { msg: object };
    const line = JSON.stringify(
      { level, ...bindings, ...detail, ...(message ? { msg: message } : {}) },
      errorReplacer,
    );
    if (level === 'error' || level === 'fatal') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };
  return {
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    debug: () => {},
    trace: () => {},
    fatal: write('fatal'),
    child: (more) => createLogger(enabled, { ...bindings, ...more }),
  };
}

function errorReplacer(_key: string, value: unknown) {
  return value instanceof Error ? { message: value.message, stack: value.stack } : value;
}

const redactedKeys = new Set(['authorization', 'cookie', 'set-cookie', 'password', 'token']);
function redact(object: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(object).map(([key, value]) => [
      key,
      redactedKeys.has(key.toLowerCase()) ? '[Redacted]' : value,
    ]),
  );
}

function parseCookies(header: string | null) {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!(name in cookies)) {
      try {
        cookies[name] = decodeURIComponent(value);
      } catch {
        cookies[name] = value;
      }
    }
  }
  return cookies;
}

function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions,
  secureRequest: boolean,
) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  parts.push(`Path=${options.path ?? '/'}`);
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.httpOnly) parts.push('HttpOnly');
  const secure = options.secure === 'auto' ? secureRequest : options.secure;
  if (secure) parts.push('Secure');
  if (options.sameSite) {
    const same = options.sameSite === true ? 'Strict' : options.sameSite;
    parts.push(`SameSite=${same[0].toUpperCase()}${same.slice(1)}`);
  }
  return parts.join('; ');
}

function parseQuery(search: string) {
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of new URLSearchParams(search)) {
    const existing = query[key];
    if (existing === undefined) query[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else query[key] = [existing, value];
  }
  return query;
}

function windowMs(value: string | number) {
  if (typeof value === 'number') return value;
  const match = /^(\d+)?\s*(second|minute|hour)s?$/.exec(value.trim());
  if (!match) return 60_000;
  const unit = match[2] === 'second' ? 1000 : match[2] === 'minute' ? 60_000 : 3_600_000;
  return Number(match[1] ?? 1) * unit;
}

class RateLimiter {
  private hits = new Map<string, { count: number; reset: number }>();
  constructor(
    private max: number,
    private window: number,
  ) {}
  take(key: string, now = Date.now()) {
    let entry = this.hits.get(key);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + this.window };
      this.hits.set(key, entry);
      if (this.hits.size > 50_000) this.sweep(now);
    }
    entry.count++;
    return {
      allowed: entry.count <= this.max,
      remaining: Math.max(0, this.max - entry.count),
      reset: entry.reset,
      max: this.max,
    };
  }
  private sweep(now: number) {
    for (const [key, entry] of this.hits) if (entry.reset <= now) this.hits.delete(key);
  }
}

let requestCounter = 0;

export function createHttpApp(options: AppOptions = {}) {
  const routes: Route[] = [];
  const closeHooks: (() => unknown)[] = [];
  const rootScope: Scope = { parent: null, hooks: new Map(), parsers: new Map() };
  const log = createLogger(options.logger ?? false);
  const bodyLimit = options.bodyLimit ?? 1024 * 1024;
  const globalLimiter = options.rateLimit
    ? new RateLimiter(options.rateLimit.max, options.rateLimit.timeWindowMs)
    : null;
  const routeLimiters = new Map<Route, RateLimiter>();
  let errorHandler: ErrorHandler | null = null;

  function makeInstance(scope: Scope): FastifyInstance {
    const instance = {} as FastifyInstance;
    const add =
      (method: Method): RouteMethod =>
      (path, optionsOrHandler, maybeHandler) => {
        const handler = (
          typeof optionsOrHandler === 'function' ? optionsOrHandler : maybeHandler
        ) as Handler<RouteGenericInterface>;
        const routeOptions = typeof optionsOrHandler === 'function' ? {} : optionsOrHandler;
        routes.push({
          method,
          path,
          segments: path.split('/'),
          options: routeOptions,
          handler,
          scope,
          instance,
        });
        return instance;
      };
    instance.get = add('GET');
    instance.post = add('POST');
    instance.put = add('PUT');
    instance.patch = add('PATCH');
    instance.delete = add('DELETE');
    instance.log = log;
    instance.register = async (plugin, pluginOptions = {}) => {
      const child: Scope = { parent: scope, hooks: new Map(), parsers: new Map() };
      await plugin(makeInstance(child), pluginOptions);
    };
    instance.addHook = (name, hook) => {
      if (name === 'onClose') closeHooks.push(hook as () => unknown);
      else {
        const list = scope.hooks.get(name) ?? [];
        list.push(hook as Hook);
        scope.hooks.set(name, list);
      }
      return instance;
    };
    instance.addContentTypeParser = (contentType, parserOptions, parse) => {
      scope.parsers.set(contentType.toLowerCase(), { parseAs: parserOptions.parseAs, parse });
      return instance;
    };
    instance.setErrorHandler = (handler) => {
      errorHandler = handler;
      return instance;
    };
    return instance;
  }

  const root = makeInstance(rootScope);

  function hooksFor(scope: Scope, name: HookName) {
    const chain: Scope[] = [];
    for (let current: Scope | null = scope; current; current = current.parent)
      chain.unshift(current);
    return chain.flatMap((item) => item.hooks.get(name) ?? []);
  }

  function parserFor(scope: Scope, contentType: string) {
    for (let current: Scope | null = scope; current; current = current.parent) {
      const parser = current.parsers.get(contentType);
      if (parser) return parser;
    }
    return undefined;
  }

  // Like Fastify's router: a fixed path segment beats a ":param" one at the same position,
  // whatever order the routes were registered in.
  function match(method: string, pathname: string) {
    const segments = pathname.split('/');
    let allowed = false;
    let best: { route: Route; params: Record<string, string>; score: string } | null = null;
    for (const route of routes) {
      if (route.segments.length !== segments.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      let score = '';
      for (let index = 0; index < segments.length; index++) {
        const expected = route.segments[index];
        if (expected.startsWith(':')) {
          if (!segments[index]) {
            ok = false;
            break;
          }
          score += '0';
          try {
            params[expected.slice(1)] = decodeURIComponent(segments[index]);
          } catch {
            params[expected.slice(1)] = segments[index];
          }
        } else if (expected !== segments[index]) {
          ok = false;
          break;
        } else score += '1';
      }
      if (!ok) continue;
      allowed = true;
      if (route.method !== method && !(method === 'HEAD' && route.method === 'GET')) continue;
      if (!best || score > best.score) best = { route, params, score };
    }
    return best
      ? { route: best.route, params: best.params, allowed }
      : { route: null, params: {}, allowed };
  }

  function clientIp(request: Request, remoteAddress: string) {
    // On Cloudflare the edge sets CF-Connecting-IP; visitors cannot forge it.
    const cf = request.headers.get('cf-connecting-ip');
    if (cf) return cf;
    const hops = options.trustProxyHops ?? 0;
    if (hops <= 0) return remoteAddress;
    const forwarded = (request.headers.get('x-forwarded-for') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    // Fastify's trustProxy(hop < n): the socket is hop 0, then X-Forwarded-For right to left.
    const chain = [remoteAddress, ...forwarded.reverse()];
    return chain[Math.min(hops, chain.length - 1)];
  }

  function corsHeaders(request: Request, headers: Headers) {
    const origin = request.headers.get('origin');
    if (!origin || !options.allowedOrigins?.includes(origin)) return;
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.append('Vary', 'Origin');
  }

  async function handle(raw: Request, remoteAddress = '127.0.0.1'): Promise<Response> {
    const url = new URL(raw.url);
    const method = raw.method.toUpperCase() as Method;
    const headerObject: Record<string, string> = {};
    raw.headers.forEach((value, key) => {
      headerObject[key] = value;
    });
    const id = `req-${(++requestCounter).toString(36)}`;
    const responseHeaders = new Headers();
    const setCookies: string[] = [];
    let status = 200;
    let sent = false;
    let payload: BodyInit | null = null;
    let responseSchema: Record<number | string, Schema> | undefined;

    const request: FastifyRequest = {
      id,
      method,
      url: url.pathname + url.search,
      headers: headerObject,
      query: parseQuery(url.search),
      params: {},
      body: undefined,
      cookies: parseCookies(raw.headers.get('cookie')),
      ip: clientIp(raw, remoteAddress),
      hostname: url.host,
      protocol: url.protocol === 'https:' ? 'https' : 'http',
      log: log.child({ reqId: id }),
      raw,
      file: async () => undefined,
      routeOptions: { url: '', method, config: {} },
    };

    const reply: FastifyReply = {
      get statusCode() {
        return status;
      },
      set statusCode(value: number) {
        status = value;
      },
      get sent() {
        return sent;
      },
      request,
      code(value) {
        status = value;
        return reply;
      },
      status(value) {
        status = value;
        return reply;
      },
      header(name, value) {
        if (name.toLowerCase() === 'set-cookie') {
          for (const item of Array.isArray(value) ? value : [String(value)]) setCookies.push(item);
        } else responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
        return reply;
      },
      headers(values) {
        for (const [name, value] of Object.entries(values)) reply.header(name, value);
        return reply;
      },
      getHeader(name) {
        return responseHeaders.get(name) ?? undefined;
      },
      removeHeader(name) {
        responseHeaders.delete(name);
        return reply;
      },
      type(contentType) {
        responseHeaders.set('Content-Type', contentType);
        return reply;
      },
      setCookie(name, value, cookieOptions = {}) {
        setCookies.push(serializeCookie(name, value, cookieOptions, request.protocol === 'https'));
        return reply;
      },
      clearCookie(name, cookieOptions = {}) {
        setCookies.push(
          serializeCookie(
            name,
            '',
            { ...cookieOptions, expires: new Date(0), maxAge: undefined },
            request.protocol === 'https',
          ),
        );
        return reply;
      },
      redirect(location, code = 302) {
        status = code;
        responseHeaders.set('Location', location);
        return reply.send();
      },
      send(value) {
        if (sent) return reply;
        sent = true;
        if (value === undefined || value === null) {
          payload = null;
        } else if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
          payload =
            value instanceof Uint8Array ? (value as unknown as BodyInit) : new Uint8Array(value);
          if (!responseHeaders.has('Content-Type'))
            responseHeaders.set('Content-Type', 'application/octet-stream');
        } else if (typeof value === 'string') {
          payload = value;
          if (!responseHeaders.has('Content-Type'))
            responseHeaders.set('Content-Type', 'text/plain; charset=utf-8');
        } else if (value instanceof ReadableStream || value instanceof Blob) {
          payload = value as BodyInit;
        } else {
          const schema =
            responseSchema?.[status] ?? responseSchema?.[`${Math.floor(status / 100)}xx`];
          payload = JSON.stringify(filterResponse(schema, value));
          if (!responseHeaders.has('Content-Type'))
            responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
        }
        return reply;
      },
    };

    const finish = () => {
      corsHeaders(raw, responseHeaders);
      for (const cookie of setCookies) responseHeaders.append('Set-Cookie', cookie);
      const body = method === 'HEAD' || status === 204 || status === 304 ? null : payload;
      return new Response(body, { status, headers: responseHeaders });
    };

    const fail = async (error: Error & { statusCode?: number; code?: string }) => {
      if (sent) return finish();
      if (errorHandler) {
        status = error.statusCode ?? 500;
        try {
          await errorHandler(error, request, reply);
        } catch (nested) {
          log.error(nested, 'Error handler failed');
        }
        if (!sent)
          reply.code(500).send({ error: { code: 'SERVER_ERROR', message: 'Internal error' } });
      } else {
        const code = error.statusCode ?? 500;
        reply.code(code).send({
          statusCode: code,
          code: error.code,
          error: code >= 500 ? 'Internal Server Error' : 'Bad Request',
          message: code >= 500 ? 'Internal Server Error' : error.message,
        });
      }
      return finish();
    };

    try {
      if (method === 'OPTIONS') {
        const origin = raw.headers.get('origin');
        if (origin && options.allowedOrigins?.includes(origin)) {
          status = 204;
          responseHeaders.set('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
          const requested = raw.headers.get('access-control-request-headers');
          if (requested) responseHeaders.set('Access-Control-Allow-Headers', requested);
          sent = true;
          return finish();
        }
      }

      if (globalLimiter) {
        const result = globalLimiter.take(request.ip);
        responseHeaders.set('x-ratelimit-limit', String(result.max));
        responseHeaders.set('x-ratelimit-remaining', String(result.remaining));
        responseHeaders.set(
          'x-ratelimit-reset',
          String(Math.ceil((result.reset - Date.now()) / 1000)),
        );
        if (!result.allowed) {
          responseHeaders.set('retry-after', String(Math.ceil((result.reset - Date.now()) / 1000)));
          return fail(
            new HttpError(429, 'Rate limit exceeded, retry in 1 minute', 'FST_ERR_RATE_LIMIT'),
          );
        }
      }

      const found = match(method, url.pathname);
      if (!found.route) {
        if (method === 'OPTIONS' || !found.allowed) {
          status = 404;
          reply.send({
            message: `Route ${method}:${url.pathname} not found`,
            error: 'Not Found',
            statusCode: 404,
          });
          return finish();
        }
        status = 405;
        reply.send({ message: 'Method Not Allowed', error: 'Method Not Allowed', statusCode: 405 });
        return finish();
      }
      const route = found.route;
      request.params = found.params;
      request.routeOptions = {
        url: route.path,
        method: route.method,
        config: route.options.config ?? {},
      };
      responseSchema = route.options.schema?.response;

      const rateConfig = route.options.config?.rateLimit;
      if (rateConfig) {
        let limiter = routeLimiters.get(route);
        if (!limiter) {
          limiter = new RateLimiter(rateConfig.max, windowMs(rateConfig.timeWindow));
          routeLimiters.set(route, limiter);
        }
        const result = limiter.take(request.ip);
        if (!result.allowed)
          return fail(
            new HttpError(429, 'Rate limit exceeded, retry in 1 minute', 'FST_ERR_RATE_LIMIT'),
          );
      }

      for (const hook of hooksFor(route.scope, 'onRequest')) {
        await hook(request, reply);
        if (sent) return finish();
      }

      // Body
      if (method !== 'GET' && method !== 'HEAD') {
        const contentType = (raw.headers.get('content-type') ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const limit = route.options.bodyLimit ?? bodyLimit;
        if (contentType === 'multipart/form-data') {
          const form = raw;
          request.file = async () => multipartFile(form, limit);
        } else {
          const declared = Number(raw.headers.get('content-length') ?? '0');
          if (declared > limit)
            return fail(
              new HttpError(413, 'Request body is too large', 'FST_ERR_CTP_BODY_TOO_LARGE'),
            );
          const bytes = raw.body ? Buffer.from(await raw.arrayBuffer()) : Buffer.alloc(0);
          if (bytes.length > limit)
            return fail(
              new HttpError(413, 'Request body is too large', 'FST_ERR_CTP_BODY_TOO_LARGE'),
            );
          const custom = contentType ? parserFor(route.scope, contentType) : undefined;
          if (custom) {
            request.body = await new Promise((resolve, reject) =>
              custom.parse(
                request,
                custom.parseAs === 'buffer' ? bytes : bytes.toString('utf8'),
                (error, value) => (error ? reject(error) : resolve(value)),
              ),
            );
          } else if (contentType === 'application/json' || contentType.endsWith('+json')) {
            if (bytes.length === 0)
              return fail(
                new HttpError(
                  400,
                  "Body cannot be empty when content-type is set to 'application/json'",
                  'FST_ERR_CTP_EMPTY_JSON_BODY',
                ),
              );
            try {
              request.body = JSON.parse(bytes.toString('utf8'));
            } catch {
              return fail(
                new HttpError(
                  400,
                  "Body is not valid JSON but content-type is set to 'application/json'",
                  'FST_ERR_CTP_INVALID_JSON_BODY',
                ),
              );
            }
          } else if (contentType === 'text/plain') {
            request.body = bytes.toString('utf8');
          } else if (bytes.length > 0 || contentType) {
            return fail(
              new HttpError(
                415,
                `Unsupported Media Type: ${contentType || 'none'}`,
                'FST_ERR_CTP_INVALID_MEDIA_TYPE',
              ),
            );
          }
        }
      }

      for (const hook of hooksFor(route.scope, 'preValidation')) {
        await hook(request, reply);
        if (sent) return finish();
      }

      const schema = route.options.schema;
      if (schema) {
        if (schema.params) request.params = validate(schema.params, request.params, 'params');
        if (schema.querystring)
          request.query = validate(schema.querystring, request.query, 'querystring');
        if (schema.headers) validate(schema.headers, request.headers, 'headers');
        if (schema.body && !(request.body === undefined && route.method === 'DELETE'))
          request.body = validate(schema.body, request.body, 'body');
      }

      for (const hook of hooksFor(route.scope, 'preHandler')) {
        await hook(request, reply);
        if (sent) return finish();
      }

      const result = await route.handler.call(route.instance, request, reply);
      if (!sent && result !== reply) reply.send(result);
      return finish();
    } catch (error) {
      return fail(error as Error & { statusCode?: number });
    }
  }

  async function inject(input: InjectOptions | string): Promise<InjectResponse> {
    const injected = typeof input === 'string' ? { url: input } : input;
    const url = new URL(injected.url, 'http://localhost');
    for (const [key, value] of Object.entries(injected.query ?? {}))
      url.searchParams.set(key, value);
    const headers = new Headers();
    for (const [key, value] of Object.entries(injected.headers ?? {}))
      if (value !== undefined) headers.set(key, String(value));
    if (injected.cookies)
      headers.set(
        'cookie',
        [
          headers.get('cookie'),
          ...Object.entries(injected.cookies).map(([key, value]) => `${key}=${value}`),
        ]
          .filter(Boolean)
          .join('; '),
      );
    const method = (injected.method ?? 'GET').toUpperCase();
    const raw = injected.payload ?? injected.body;
    let body: BodyInit | undefined;
    if (raw !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (
        typeof raw === 'string' ||
        raw instanceof Uint8Array ||
        raw instanceof ArrayBuffer ||
        raw instanceof FormData
      ) {
        body = raw as BodyInit;
      } else {
        body = JSON.stringify(raw);
        if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      }
    }
    if (typeof body === 'string' && !headers.has('content-type'))
      headers.set('content-type', 'text/plain');
    if (body !== undefined && !(body instanceof FormData))
      headers.set(
        'content-length',
        String(
          typeof body === 'string' ? Buffer.byteLength(body) : (body as Uint8Array).byteLength,
        ),
      );
    const response = await handle(
      new Request(url, { method, headers, body }),
      injected.remoteAddress ?? '127.0.0.1',
    );
    const bytes = Buffer.from(await response.arrayBuffer());
    const headerRecord: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => {
      if (key !== 'set-cookie') headerRecord[key] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) headerRecord['set-cookie'] = cookies.length === 1 ? cookies[0] : cookies;
    const text = bytes.toString('utf8');
    return {
      statusCode: response.status,
      headers: headerRecord,
      body: text,
      payload: text,
      rawPayload: bytes,
      json: () => JSON.parse(text),
      cookies: cookies.map((cookie) => {
        const [pair] = cookie.split(';');
        const index = pair.indexOf('=');
        return { name: pair.slice(0, index), value: decodeURIComponent(pair.slice(index + 1)) };
      }),
    };
  }

  function openapi() {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const route of routes) {
      const path = route.path.replace(/:(\w+)/g, '{$1}');
      const schema = route.options.schema ?? {};
      const parameters: unknown[] = [];
      for (const [where, source] of [
        ['path', schema.params],
        ['query', schema.querystring],
      ] as const)
        for (const [name, property] of Object.entries(source?.properties ?? {}))
          parameters.push({
            in: where,
            name,
            required: where === 'path' || source?.required?.includes(name),
            schema: property,
          });
      paths[path] ??= {};
      paths[path][route.method.toLowerCase()] = {
        tags: schema.tags,
        summary: schema.summary,
        ...(parameters.length ? { parameters } : {}),
        ...(schema.body
          ? { requestBody: { content: { 'application/json': { schema: schema.body } } } }
          : {}),
        responses: Object.fromEntries(
          Object.entries(schema.response ?? { 200: {} }).map(([code, body]) => [
            code,
            { description: 'Default Response', content: { 'application/json': { schema: body } } },
          ]),
        ),
      };
    }
    return {
      openapi: '3.0.3',
      info: {
        title: options.openapi?.title ?? 'API',
        version: options.openapi?.version ?? '0.0.0',
      },
      paths,
    };
  }

  return {
    instance: root,
    fetch: (request: Request) => handle(request),
    handle,
    inject,
    swagger: openapi,
    log,
    async close() {
      for (const hook of closeHooks) await hook();
    },
  };
}

async function multipartFile(raw: Request, limit: number): Promise<MultipartFile | undefined> {
  let form: FormData;
  try {
    form = await raw.formData();
  } catch {
    throw new HttpError(406, 'the request is not multipart', 'FST_INVALID_MULTIPART_CONTENT_TYPE');
  }
  const fields: Record<string, unknown> = {};
  let found = null as { name: string; file: File } | null;
  form.forEach((value, name) => {
    if (typeof value === 'string') fields[name] = { value, fieldname: name, type: 'field' };
    else if (!found) found = { name, file: value as File };
  });
  if (!found) return undefined;
  const { name, file } = found;
  return {
    filename: file.name,
    mimetype: file.type || 'application/octet-stream',
    encoding: '7bit',
    fieldname: name,
    fields,
    file: { truncated: file.size > limit },
    toBuffer: async () => {
      if (file.size > limit)
        throw new HttpError(413, 'request file too large', 'FST_REQ_FILE_TOO_LARGE');
      return Buffer.from(await file.arrayBuffer());
    },
  };
}

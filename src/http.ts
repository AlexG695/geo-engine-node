import { generateHMACSignature } from './crypto.js';
import {
  APIError,
  APIServiceError,
  AuthenticationError,
  ForbiddenError,
  GeofenceNotFoundError,
  InvitationPendingError,
  LastAdminError,
  LastSubjectError,
  NetworkError,
  QuotaExceededError,
  RateLimitError,
  RuleNotFoundError,
  SpatialAPIError,
  SpatialErrorDetail,
  TimeoutError,
  UserAlreadyExistsError,
  UserNotFoundError,
  ValidationError,
} from './errors.js';
import type { GeoEngineOptions } from './models.js';
import { SDK_VERSION } from './version.js';

export const USER_AGENT = `GeoEngineNodeSDK/${SDK_VERSION}`;

export interface RequestOptions {
  method?: string;
  endpoint: string;
  body?: unknown;
  timeout?: number;
  isSpatial?: boolean;
  /**
   * Disables automatic retries for non-idempotent requests (e.g., createGeofence).
   */
  noRetry?: boolean;
  /**
   * Marks a Users / GeoIdentity call: the `{ success, data }` envelope is unwrapped,
   * errors are parsed into APIServiceError subclasses, and only GET requests are
   * retried automatically (writes such as invitations must not be sent twice).
   */
  isApiService?: boolean;
}

/**
 * Parses raw error responses into typed GeoEngine errors matching Go SDK parseSpatialError.
 */
export function parseHttpError(
  statusCode: number,
  bodyText: string,
  isSpatial = false
): APIError {
  let parsedErrorContainer: {
    error?: {
      code?: number;
      message?: string;
      status?: string;
      details?: SpatialErrorDetail[];
    };
    message?: string;
  } | null = null;

  try {
    parsedErrorContainer = JSON.parse(bodyText);
  } catch {
    // Non-JSON response body
  }

  const container = parsedErrorContainer?.error;
  let code = container?.status ?? '';
  let message = container?.message ?? parsedErrorContainer?.message ?? bodyText.trim();
  const details = container?.details ?? [];

  if (container?.details && container.details.length > 0) {
    for (const detail of container.details) {
      if (detail.reason) {
        code = detail.reason;
        break;
      }
    }
  }

  if (!code) {
    switch (statusCode) {
      case 204:
      case 404:
        code = 'NOT_FOUND';
        break;
      case 402:
        code = 'QUOTA_EXCEEDED';
        break;
      case 429:
        code = 'RATE_LIMITED';
        break;
      case 401:
        code = 'UNAUTHORIZED';
        break;
      case 403:
        code = 'FORBIDDEN';
        break;
      default:
        code = '';
    }
  }

  if (!message) {
    message = `HTTP ${statusCode}`;
  }

  // Map to specific semantic subclasses
  if (statusCode === 204 || statusCode === 404 || code === 'NOT_FOUND') {
    return new GeofenceNotFoundError(message, statusCode, details);
  }
  if (statusCode === 402 || code === 'QUOTA_EXCEEDED') {
    return new QuotaExceededError(message, statusCode, details);
  }
  if (statusCode === 429 || code === 'RATE_LIMITED') {
    return new RateLimitError(message, statusCode, details);
  }
  if (statusCode === 401 || code === 'UNAUTHORIZED' || code === 'MISSING_API_KEY' || code === 'MISSING_ORGANIZATION') {
    return new AuthenticationError(message, statusCode, details);
  }
  if (statusCode === 403 || code === 'FORBIDDEN') {
    return new ForbiddenError(message, statusCode, details);
  }

  if (isSpatial) {
    return new SpatialAPIError(statusCode, code, message, undefined, details);
  }

  return new APIError(statusCode, message);
}

/**
 * Parses an api-service error body (Users and GeoIdentity endpoints) into a typed error.
 * Equivalent to Go's parseAPIServiceError + APIServiceError.sentinel.
 */
export function parseApiServiceError(statusCode: number, bodyText: string): APIError {
  let parsed: {
    error?: { message?: string; status?: string; details?: SpatialErrorDetail[] };
  } | null = null;

  try {
    parsed = JSON.parse(bodyText);
  } catch {
    // Non-JSON response body
  }

  const container = parsed && typeof parsed === 'object' ? parsed.error : undefined;
  const details = Array.isArray(container?.details) ? container.details : [];
  let code = '';
  let message = '';

  if (container && typeof container === 'object') {
    code = container.status ?? '';
    message = container.message ?? '';
    const withReason = details.find(d => d?.reason);
    if (withReason?.reason) {
      code = withReason.reason;
    }
  } else {
    message = bodyText.trim();
  }

  if (!message) {
    message = `HTTP ${statusCode}`;
  }

  switch (code) {
    case 'USER_NOT_FOUND':
    case 'USER_REVOKED':
      return new UserNotFoundError(message, statusCode, code, details);
    case 'RULE_NOT_FOUND':
      return new RuleNotFoundError(message, statusCode, code, details);
    case 'USER_ALREADY_EXISTS':
      return new UserAlreadyExistsError(message, statusCode, code, details);
    case 'INVITATION_PENDING':
      return new InvitationPendingError(message, statusCode, code, details);
    case 'LAST_ADMIN':
      return new LastAdminError(message, statusCode, code, details);
    case 'LAST_SUBJECT':
      return new LastSubjectError(message, statusCode, code, details);
    case 'QUOTA_EXCEEDED':
      return new QuotaExceededError(message, statusCode, details);
    case 'RATE_LIMITED':
      return new RateLimitError(message, statusCode, details);
    case 'MISSING_API_KEY':
    case 'MISSING_ORGANIZATION':
      return new AuthenticationError(message, statusCode, details);
  }

  switch (statusCode) {
    case 401:
      return new AuthenticationError(message, statusCode, details);
    case 403:
      return new ForbiddenError(message, statusCode, details);
    case 402:
      return new QuotaExceededError(message, statusCode, details);
    case 429:
      return new RateLimitError(message, statusCode, details);
  }

  return new APIServiceError(statusCode, code, message, details);
}

export interface HttpClientConfig {
  environment: string;
  managementUrl: string;
  ingestUrl: string;
  apiServiceUrl: string;
  timeout: number;
  identityTimeoutMs: number;
  maxRetries: number;
  batchSize: number;
  flushInterval: number;
  bufferSize: number;
  fetch: (...args: any[]) => Promise<any>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Ensures a configured service URL is safe to send credentials to:
 * https, or http only for loopback hosts. Throws before any request is made.
 */
export function assertSecureServiceUrl(name: string, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ValidationError(`GeoEngine: ${name} no es una URL válida.`);
  }
  if (parsed.protocol === 'https:') {
    return;
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return;
  }
  throw new ValidationError(
    `GeoEngine: ${name} debe usar https (http solo se permite para localhost, 127.0.0.1 o ::1).`
  );
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (headerValue === null) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed === '') {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const targetTime = Date.parse(trimmed);
  if (Number.isNaN(targetTime)) {
    return null;
  }
  return Math.max(0, targetTime - Date.now());
}

async function readTextWithAbort(
  response: {
    text: () => Promise<string>;
    body?: { cancel?: () => Promise<unknown> | unknown } | null;
  },
  signal: AbortSignal
): Promise<string> {
  if (signal.aborted) {
    void Promise.resolve(response.body?.cancel?.()).catch(() => {});
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      void Promise.resolve(response.body?.cancel?.()).catch(() => {});
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve(response.text()).then(
      (text) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(text);
      },
      (err: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise<void>(resolve =>
    (globalThis as typeof globalThis & {
      setTimeout: (handler: () => void, timeout?: number) => unknown;
    }).setTimeout(() => resolve(), ms)
  );
}

function clearTimeoutSafely(timeoutId: unknown): void {
  (globalThis as typeof globalThis & {
    clearTimeout: (id: unknown) => void;
  }).clearTimeout(timeoutId);
}

function assertPositiveFinite(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ValidationError(`GeoEngine: ${name} debe ser un número finito mayor a 0.`);
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`GeoEngine: ${name} debe ser un entero positivo.`);
  }
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ValidationError(`GeoEngine: ${name} debe ser un entero mayor o igual a 0.`);
  }
}

/**
 * Robust HTTP client handling authentication headers, HMAC generation,
 * timeouts via AbortController, and exponential backoff retries.
 */
export class HttpClient {
  #apiKey: string;
  #jwtToken?: string;
  private readonly config: HttpClientConfig;
  private readonly frozenOptions: Readonly<HttpClientConfig>;

  constructor(options: GeoEngineOptions = {}) {
    const defaultManagement = 'https://management.geoengine.dev';
    const defaultIngest = 'https://ingest.geoengine.dev';
    const defaultApiService = 'https://api.geoengine.dev';

    this.#apiKey = options.apiKey ?? '';
    this.#jwtToken = options.jwtToken;
    const resolvedUrls = {
      managementUrl: options.baseUrl ?? options.managementUrl ?? defaultManagement,
      ingestUrl: options.baseUrl ?? options.ingestUrl ?? defaultIngest,
      apiServiceUrl: options.baseUrl ?? options.apiServiceUrl ?? defaultApiService,
    };
    const urlLabels: Record<keyof typeof resolvedUrls, string> = {
      managementUrl: options.baseUrl !== undefined ? 'baseUrl' : 'managementUrl',
      ingestUrl: options.baseUrl !== undefined ? 'baseUrl' : 'ingestUrl',
      apiServiceUrl: options.baseUrl !== undefined ? 'baseUrl' : 'apiServiceUrl',
    };
    for (const key of Object.keys(resolvedUrls) as Array<keyof typeof resolvedUrls>) {
      assertSecureServiceUrl(urlLabels[key], resolvedUrls[key]);
    }

    const timeout = options.timeout ?? 10000;
    const identityTimeoutMs = options.identityTimeoutMs ?? 500;
    const maxRetries = options.maxRetries ?? 2;
    const batchSize = options.batchSize ?? 100;
    const flushInterval = options.flushInterval ?? 500;
    const bufferSize = options.bufferSize ?? 5000;

    assertPositiveFinite('timeout', timeout);
    assertPositiveFinite('identityTimeoutMs', identityTimeoutMs);
    assertNonNegativeInteger('maxRetries', maxRetries);
    assertPositiveInteger('batchSize', batchSize);
    assertPositiveFinite('flushInterval', flushInterval);
    assertPositiveInteger('bufferSize', bufferSize);

    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
      throw new ValidationError('GeoEngine: fetch debe ser una función.');
    }

    const defaultFetch: HttpClientConfig['fetch'] = (...args: unknown[]) => {
      const f = (globalThis as { fetch?: (...a: unknown[]) => Promise<unknown> }).fetch;
      if (typeof f !== 'function') {
        throw new ValidationError('GeoEngine: globalThis.fetch is not available; pass a custom fetch option.');
      }
      return f.call(globalThis, ...args);
    };

    this.config = {
      environment: options.environment ?? 'live',
      ...resolvedUrls,
      timeout,
      identityTimeoutMs,
      maxRetries,
      batchSize,
      flushInterval,
      bufferSize,
      fetch: options.fetch ?? defaultFetch,
    };
    this.frozenOptions = Object.freeze({ ...this.config });
  }

  /** Removes the API key and JWT from text that may be echoed into error messages. */
  #redact(text: string): string {
    let out = text;
    for (const secret of [this.#apiKey, this.#jwtToken]) {
      if (secret && secret.trim() !== '') {
        out = out.split(secret).join('[REDACTED]');
        const trimmed = secret.trim();
        if (trimmed !== secret) {
          out = out.split(trimmed).join('[REDACTED]');
        }
      }
    }
    return out;
  }

  get options(): Readonly<HttpClientConfig> {
    return this.frozenOptions;
  }

  toJSON(): Record<string, unknown> {
    return {
      apiKey: '[REDACTED]',
      ...(this.#jwtToken ? { jwtToken: '[REDACTED]' } : {}),
      environment: this.config.environment,
      managementUrl: this.config.managementUrl,
      ingestUrl: this.config.ingestUrl,
      apiServiceUrl: this.config.apiServiceUrl,
      timeout: this.config.timeout,
      identityTimeoutMs: this.config.identityTimeoutMs,
      maxRetries: this.config.maxRetries,
      batchSize: this.config.batchSize,
      flushInterval: this.config.flushInterval,
      bufferSize: this.config.bufferSize,
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): Record<string, unknown> {
    return this.toJSON();
  }

  /**
   * Executes an HTTP request with timeout, authentication headers and exponential backoff retry.
   */
  async request<T>(opts: RequestOptions): Promise<T> {
    const method = opts.method ?? 'POST';
    const timeoutMs = opts.timeout ?? this.config.timeout;
    const maxRetries =
      opts.noRetry || (opts.isApiService && method !== 'GET') ? 0 : this.config.maxRetries;
    const fetchFn = this.config.fetch;

    let attempt = 0;
    while (true) {
      attempt++;
      const controller = new (globalThis as typeof globalThis & {
        AbortController: new () => AbortController;
      }).AbortController();
      const timeoutId = (globalThis as typeof globalThis & {
        setTimeout: (handler: () => void, timeout?: number) => unknown;
      }).setTimeout(() => controller.abort(), timeoutMs);

      const now = Date.now();
      const headers: Record<string, string> = {
        ...(opts.isApiService
          ? { Accept: 'application/json' }
          : { 'Content-Type': 'application/json' }),
        'X-API-Key': this.#apiKey,
        'X-Geo-Environment': this.config.environment,
        'X-Request-Time': now.toString(),
        'X-Signature': await generateHMACSignature(this.#apiKey, now),
        'User-Agent': USER_AGENT,
      };

      if (opts.isApiService && opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      if (this.#jwtToken) {
        headers['Authorization'] = `Bearer ${this.#jwtToken}`;
      }

      try {
        const response = await fetchFn(opts.endpoint, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
          // Never follow redirects: custom headers (X-API-Key, X-Signature) are not
          // stripped by fetch on cross-origin redirects.
          redirect: 'manual',
        });

        // Handle 204 No Content
        if (response.status === 204) {
          await Promise.resolve(response.body?.cancel?.()).catch(() => {});
          if (opts.isSpatial) {
            throw new GeofenceNotFoundError('geofence not found', 204);
          }
          return null as T;
        }

        // Retry on 429 (rate limit) or 5xx server errors
        if ((response.status === 429 || response.status >= 500) && attempt <= maxRetries) {
          let retryDelay: number | null = null;
          let skipRetry = false;
          if (response.status === 429) {
            const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
            if (retryAfter !== null) {
              if (retryAfter > timeoutMs) {
                skipRetry = true;
              } else {
                retryDelay = retryAfter;
              }
            }
          }
          if (!skipRetry) {
            await Promise.resolve(response.body?.cancel?.()).catch(() => {});
            clearTimeoutSafely(timeoutId);
            const delay = retryDelay ?? Math.min(100 * Math.pow(2, attempt) + Math.random() * 50, 2000);
            await sleepMs(delay);
            continue;
          }
        }

        const responseText = this.#redact(await readTextWithAbort(response, controller.signal));

        if (!response.ok) {
          throw opts.isApiService
            ? parseApiServiceError(response.status, responseText)
            : parseHttpError(response.status, responseText, opts.isSpatial);
        }

        if (!responseText || responseText.trim() === '') {
          return null as T;
        }

        let json: any;
        try {
          json = JSON.parse(responseText);
        } catch {
          throw new APIError(response.status, 'invalid JSON response from server');
        }

        // api-service responses are wrapped in { success: boolean, data: T }
        if ((opts.isSpatial || opts.isApiService) && typeof json === 'object' && json !== null && 'success' in json) {
          if (!json.success) {
            throw opts.isApiService
              ? parseApiServiceError(response.status, responseText)
              : parseHttpError(response.status, responseText, true);
          }
          return json.data as T;
        }

        return json as T;
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
        ) {
          throw new TimeoutError(timeoutMs);
        }

        // If it's already an API error (from response handling or invalid JSON), rethrow without retrying
        if (err instanceof APIError) {
          throw err;
        }

        // Network error (fetch failure): retry if attempts remain
        if (attempt <= maxRetries) {
          clearTimeoutSafely(timeoutId);
          const delay = Math.min(100 * Math.pow(2, attempt) + Math.random() * 50, 2000);
          await sleepMs(delay);
          continue;
        }

        const rawMsg = err instanceof Error ? err.message : String(err);
        throw new NetworkError(this.#redact(rawMsg));
      } finally {
        clearTimeoutSafely(timeoutId);
      }
    }
  }
}

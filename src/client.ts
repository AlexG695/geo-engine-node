import { ClientClosedError, ValidationError } from './errors.js';
import { GeoIdentityService } from './geoidentity.js';
import { HttpClient, type HttpClientConfig } from './http.js';
import { IdentityService } from './identity/evaluate.js';
import { AsyncIngester } from './ingester.js';
import type {
  GeoEngineOptions,
  SpatialGeneralRequest,
  SpatialGeneralResult,
  SpatialValidationRequest,
  SpatialValidationResult,
} from './models.js';
import { SpatialService } from './spatial.js';
import { UsersService } from './users.js';
import {
  validateAndNormalizePolygon,
  validateCoordinates,
  validateDeviceId,
} from './validation.js';

/**
 * GeoEngine Client for interacting with GeoEngine APIs over HTTP REST.
 * Equivalent to Go's Client struct.
 */
export class GeoEngine {
  #apiKey: string;
  private readonly http: HttpClient;
  private isClosed = false;

  /**
   * Spatial provides point-in-polygon querying and geofence validation capabilities.
   */
  readonly spatial: SpatialService;

  /**
   * Alias for spatial (to maintain exact casing compatibility with Go client.Spatial).
   */
  readonly Spatial: SpatialService;

  /**
   * Users manages organization members, roles and invitations.
   */
  readonly users: UsersService;

  /**
   * Alias for users (matches Go client.Users).
   */
  readonly Users: UsersService;

  /**
   * GeoIdentity manages GeoIdentity access rules for users and the organization.
   */
  readonly geoIdentity: GeoIdentityService;

  /**
   * Alias for geoIdentity (matches Go client.GeoIdentity).
   */
  readonly GeoIdentity: GeoIdentityService;

  /**
   * Server-only runtime decision client for `POST /v1/evaluate`.
   */
  readonly identity: IdentityService;

  /**
   * Initializes a new GeoEngine client instance.
   *
   * @param apiKey Your GeoEngine API Key (required)
   * @param options Optional configuration parameters
   */
  constructor(apiKeyOrOptions: string | GeoEngineOptions, maybeOptions: GeoEngineOptions = {}) {
    let resolvedOptions: GeoEngineOptions;

    if (typeof apiKeyOrOptions === 'string') {
      resolvedOptions = { ...maybeOptions, apiKey: apiKeyOrOptions };
    } else if (typeof apiKeyOrOptions === 'object' && apiKeyOrOptions !== null) {
      resolvedOptions = { ...apiKeyOrOptions };
    } else {
      resolvedOptions = {};
    }

    if (!resolvedOptions.apiKey || resolvedOptions.apiKey.trim() === '') {
      throw new ValidationError('GeoEngine: API Key es requerida.');
    }

    this.#apiKey = resolvedOptions.apiKey;
    this.http = new HttpClient(resolvedOptions);
    this.spatial = new SpatialService(this.http);
    this.Spatial = this.spatial;
    const isClosed = () => this.isClosed;
    this.users = new UsersService(this.http, isClosed);
    this.Users = this.users;
    this.geoIdentity = new GeoIdentityService(this.http, isClosed);
    this.GeoIdentity = this.geoIdentity;
    this.identity = new IdentityService({
      getBaseUrl: () => this.http.options.apiServiceUrl,
      getApiKey: () => this.#apiKey,
      getTimeoutMs: () => this.http.options.identityTimeoutMs,
      getFetch: () => this.http.options.fetch,
      isClosed,
    });
  }

  /**
   * Current configuration options (without secret apiKey).
   */
  get options(): Readonly<HttpClientConfig> {
    return this.http.options;
  }

  toJSON(): Record<string, unknown> {
    return {
      apiKey: '[REDACTED]',
      closed: this.isClosed,
      options: this.http.toJSON(),
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): Record<string, unknown> {
    return this.toJSON();
  }

  /**
   * Sends device coordinates over HTTP REST.
   * Equivalent to Go's Client.SendLocation.
   *
   * @param deviceId Unique vehicle/device identifier
   * @param lat Decimal latitude
   * @param lng Decimal longitude
   */
  async sendLocation(deviceId: string, lat: number, lng: number): Promise<void> {
    if (this.isClosed) {
      throw new ClientClosedError();
    }

    const validId = validateDeviceId(deviceId);
    validateCoordinates(lat, lng);

    const payload = {
      device_id: validId,
      latitude: lat,
      longitude: lng,
      timestamp: Math.floor(Date.now() / 1000),
    };

    const endpoint = `${this.http.options.ingestUrl.replace(/\/+$/, '')}/ingest`;
    await this.http.request({
      endpoint,
      method: 'POST',
      body: payload,
    });
  }

  /**
   * Creates a spatial geofence polygon in PostGIS via the management REST API.
   * Automatically validates and closes the polygon ring.
   * Equivalent to Go's Client.CreateGeofence.
   *
   * @param name Geofence name
   * @param coordinates Array of [latitude, longitude] pairs (at least 3 coordinates)
   * @param webhookUrl Optional webhook URL triggered upon enter/exit
   */
  async createGeofence(
    name: string,
    coordinates: Array<[number, number] | number[]>,
    webhookUrl?: string
  ): Promise<unknown> {
    if (this.isClosed) {
      throw new ClientClosedError();
    }

    if (!name || typeof name !== 'string' || name.trim() === '') {
      throw new ValidationError('geoengine: name is required');
    }

    const polygon = validateAndNormalizePolygon(coordinates);

    const payload = {
      name: name.trim(),
      webhook_url: webhookUrl,
      geojson: {
        type: 'Polygon',
        coordinates: [polygon],
      },
    };

    const endpoint = `${this.http.options.managementUrl.replace(/\/+$/, '')}/geofences`;
    return this.http.request({
      endpoint,
      method: 'POST',
      body: payload,
      noRetry: true,
    });
  }

  // --- Spatial Validation Direct Shortcuts ---

  /**
   * Validates if coordinates fall within a geofence by ID via the Spatial service.
   * Shortcut matching Go's Client.ValidateSpatialPoint.
   */
  async validateSpatialPoint(
    geofenceId: string,
    lat: number,
    lng: number
  ): Promise<SpatialValidationResult> {
    if (this.isClosed) {
      throw new ClientClosedError();
    }
    return this.spatial.validatePoint(geofenceId, lat, lng);
  }

  /**
   * Validates if coordinates fall within a geofence via the Spatial service.
   * Shortcut matching Go's Client.ValidateSpatialLocation.
   */
  async validateSpatialLocation(
    req: SpatialValidationRequest
  ): Promise<SpatialValidationResult> {
    if (this.isClosed) {
      throw new ClientClosedError();
    }
    return this.spatial.validateLocation(req);
  }

  /**
   * Validates coordinates against all active geofences via the Spatial service.
   * Shortcut matching Go's Client.ValidateSpatialGeneral.
   */
  async validateSpatialGeneral(
    lat: number,
    lng: number
  ): Promise<SpatialGeneralResult> {
    if (this.isClosed) {
      throw new ClientClosedError();
    }
    return this.spatial.validateGeneral(lat, lng);
  }

  /**
   * Validates coordinates against all active geofences via the Spatial service.
   * Shortcut matching Go's Client.ValidateSpatialGeneralLocation.
   */
  async validateSpatialGeneralLocation(
    req: SpatialGeneralRequest
  ): Promise<SpatialGeneralResult> {
    if (this.isClosed) {
      throw new ClientClosedError();
    }
    return this.spatial.validateGeneralLocation(req);
  }

  /**
   * Instantiates a new AsyncIngester connected to this client.
   * Matches Go NewAsyncIngester.
   *
   * @param bufferSize Queue buffer capacity (default: options.bufferSize ?? 5000)
   * @param batchSize Batch size before flushing (default: options.batchSize ?? 100)
   * @param flushIntervalMs Flush interval in ms (default: options.flushInterval ?? 500)
   */
  createAsyncIngester(
    bufferSize?: number,
    batchSize?: number,
    flushIntervalMs?: number
  ): AsyncIngester {
    return new AsyncIngester(
      this,
      bufferSize ?? this.http.options.bufferSize,
      batchSize ?? this.http.options.batchSize,
      flushIntervalMs ?? this.http.options.flushInterval
    );
  }

  /**
   * Closes the client, marking it inactive. Idempotent.
   * Subsequent requests will throw ClientClosedError.
   * Equivalent to Go's Client.Close.
   */
  close(): void {
    this.isClosed = true;
  }
}

/**
 * Default export matching standard Node.js module import.
 */
export default GeoEngine;

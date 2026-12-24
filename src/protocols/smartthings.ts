import { Device } from '../device/index.js';
import { SmartThingsNotAvailable } from '../errors.js';
import { request } from '../lib/http.js';
import { SamsungPlatform } from '../platform.js';
import {
  SmartThingsAttribute,
  SmartThingsClientState,
  SmartThingsCommand,
  SmartThingsDeviceStatus,
  SmartThingsModeMap,
  SmartThingsRequestConfig,
  SmartThingsStorage,
} from '../types/index.js';

const STORAGE_KEY = 'smartthings';

const OAUTH_TOKEN_URL = 'https://api.smartthings.com/oauth/token';
const MAX_STATE_AGE = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT = 5 * 1000;
const RETRY_DELAYS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];
const PAYMENT_PAUSE = 60 * 60 * 1000;
// A status read is two API calls (refresh, then status), and the paid plan has a monthly call limit.
const STATUS_INTERVAL = 60 * 1000;

function parseStateValue(attr?: SmartThingsAttribute): string | null {
  const value = attr?.value || null;

  if (!value || !attr?.timestamp) {
    return value;
  }

  const updatedAt = Date.parse(attr.timestamp);
  if (Number.isNaN(updatedAt) || Date.now() - updatedAt > MAX_STATE_AGE) {
    return null;
  }

  return value;
}

// The token endpoint answering 400/401 means the refresh token was rejected; retrying will not fix it.
function isAuthorizationRejected(error: any): boolean {
  const status = error?.status;
  return status === 400 || status === 401;
}

export class SmartThingsManager {
  private storage!: SmartThingsStorage;
  private clientId: string | undefined;
  private clientSecret: string | undefined;
  // Personal access token, used when there is no OAuth authorization. It cannot be refreshed.
  private apiKey: string | undefined;

  private available = false;
  private pausedUntil = 0;

  private refreshPromise: Promise<void> | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;

  constructor(private platform: SamsungPlatform) {
    this.clientId = platform.config.clientId;
    this.clientSecret = platform.config.clientSecret;
    this.apiKey = platform.config.apiKey?.trim();
  }

  public get isAvailable(): boolean {
    // Checked first: the token is still valid while paused, so the reload below would make SmartThings available again.
    if (Date.now() < this.pausedUntil) {
      return false;
    }

    // A new authorization from the configuration interface comes with a valid token
    if (!this.available && !this.apiKey && this.storage) {
      void this.storage.reload().then(() => this.hasValidToken() && this.authenticate());
    }

    return this.available;
  }

  public async start(): Promise<void> {
    if (this.clientId && this.clientSecret) {
      this.storage = this.platform.storage.get(STORAGE_KEY);
    }

    if (this.storage?.accessToken) {
      this.apiKey = undefined;

      if (await this.authenticate()) {
        this.platform.log.info('[SmartThings] Successfully initialized and authenticated.');
      }
    } else if (this.apiKey) {
      this.available = true;
      this.platform.log.info('[SmartThings] Using the personal access token (apiKey) from your config.');
    } else if (this.storage) {
      this.platform.log.info('[SmartThings] No access token found. Follow the authorization flow...');
    }
  }

  private async authenticate(): Promise<boolean> {
    try {
      await this.ensureValidToken();

      this.retryAttempt = 0;
      this.scheduleRefresh();

      return true;
    } catch {
      return false;
    }
  }

  private async ensureValidToken(): Promise<void> {
    if (this.apiKey) {
      return;
    }

    if (this.hasValidToken()) {
      this.available = true;
      return;
    }

    this.platform.log.debug('[SmartThings] Token is expiring soon or expired. Refreshing token...');

    return this.refreshToken();
  }

  // Refresh token if it's expiring in the next 30 minutes
  private hasValidToken(): boolean {
    return this.storage.expiresAt - Date.now() >= 30 * 60 * 1000;
  }

  private refreshToken(): Promise<void> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      try {
        await this.refreshAccessToken();

        this.available = true;
      } catch (error: any) {
        this.available = false;

        // A rejected refresh token needs a new authorization; anything else (network, timeout) is retried.
        if (isAuthorizationRejected(error)) {
          // Marked as expired, so only a new authorization makes SmartThings available again.
          this.storage.expiresAt = 0;
          clearTimeout(this.refreshTimer || undefined);
          this.platform.log.error(`[SmartThings] Authorization was rejected: ${error.message}`);
          this.platform.log.info('[SmartThings] Please follow the authorization flow again...');
        } else {
          this.platform.log.error(`[SmartThings] Could not refresh the access token: ${error.message}`);
          this.scheduleRetry();
        }

        throw error;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  private scheduleRefresh(): void {
    // Calculate exact time until the next 15 minutes before token expiration
    const delay = Math.max(this.storage.expiresAt - Date.now() - 15 * 60 * 1000, 0);

    this.setTimer(delay);
  }

  private scheduleRetry(): void {
    const delay = RETRY_DELAYS[Math.min(this.retryAttempt, RETRY_DELAYS.length - 1)];

    this.retryAttempt++;
    this.platform.log.info(`[SmartThings] Retrying in ${Math.round(delay / 60000)} minute(s)...`);

    this.setTimer(delay);
  }

  private setTimer(delay: number): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = setTimeout(() => void this.authenticate(), delay);
  }

  private async refreshAccessToken(): Promise<void> {
    const credentialsBase64 = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');

    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${credentialsBase64}`,
    };

    const response = await request<any>(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.storage.refreshToken,
      }).toString(),
      timeout: REQUEST_TIMEOUT,
    });

    this.storage.accessToken = response.access_token;
    this.storage.refreshToken = response.refresh_token || this.storage.refreshToken;
    this.storage.expiresAt = Date.now() + response.expires_in * 1000;

    this.platform.log.debug('[SmartThings] Access token refreshed successfully');
  }

  private rejectApiKey(): void {
    // Requests that were already on their way get a 401 too.
    if (!this.available) {
      return;
    }

    this.available = false;
    this.platform.log.error(
      '[SmartThings] The personal access token (apiKey) was rejected. It expired or was revoked: tokens created since December 30, 2024 only last 24 hours. ' +
        'Set a working token and restart Homebridge, or connect SmartThings from the plugin settings.',
    );
  }

  // 402 Payment Required applies to the whole account, so every request for every TV would get it until a plan is active or its monthly quota resets.
  private pauseForPayment(): void {
    // Requests that were already on their way get a 402 too.
    if (Date.now() < this.pausedUntil) {
      return;
    }

    this.pausedUntil = Date.now() + PAYMENT_PAUSE;
    this.platform.log.warn(
      '[SmartThings] 402 Payment Required: no active API plan, or its monthly call limit is used up (see https://developer.smartthings.com/console/service-integrations). ' +
        'SmartThings is paused for 1 hour.',
    );
  }

  public async send<T>(config: SmartThingsRequestConfig, isRetry = false): Promise<T> {
    if (!this.isAvailable) {
      throw new SmartThingsNotAvailable();
    }

    await this.ensureValidToken();

    const { endpoint, commands } = config;

    const method = commands ? 'POST' : config.method || 'GET';
    const data = commands ? { commands: Array.isArray(commands) ? commands : [commands] } : undefined;

    const headers = { Authorization: `Bearer ${this.apiKey || this.storage.accessToken}`, 'Content-Type': 'application/json' };

    try {
      const response = await request<any>(endpoint, {
        method,
        headers,
        body: data && JSON.stringify(data),
        timeout: REQUEST_TIMEOUT,
      });

      if (response?.error) {
        throw new Error(response.error.message || response.error);
      }

      return response as T;
    } catch (error: any) {
      if (error.status === 401 && this.apiKey) {
        this.rejectApiKey();
      } else if (error.status === 401 && !isRetry) {
        // The access token was revoked or expired early: refresh it once and repeat the request.
        await this.refreshToken();
        return this.send<T>(config, true);
      }

      if (error.status === 402) {
        this.pauseForPayment();
      }

      const apiError = error.data?.error;

      throw new Error(apiError?.details?.[0]?.message || apiError?.message || error.message, { cause: error });
    }
  }
}

export class SmartThingsClient {
  private deviceId: string | undefined;
  private apiStatusUrl: string;
  private apiCommandUrl: string;
  private readonly manager: SmartThingsManager;

  private state: SmartThingsClientState = {
    pictureMode: null,
    soundMode: null,
    tvChannel: null,
    tvChannelName: null,
    inputSource: null,
  };
  private pictureModes: SmartThingsModeMap[] = [];
  private soundModes: SmartThingsModeMap[] = [];

  private lastUpdate = 0;
  private lastCommand = 0;
  private updatePromise: Promise<SmartThingsClientState> | null = null;

  constructor(
    private device: Device,
    platform: SamsungPlatform,
  ) {
    this.manager = platform.smartthingsManager;

    this.deviceId = this.device.config.deviceId;

    const apiBaseUrl = `https://api.smartthings.com/v1/devices/${this.deviceId}`;
    this.apiStatusUrl = `${apiBaseUrl}/status`;
    this.apiCommandUrl = `${apiBaseUrl}/commands`;

    // The source and modes may have changed while the TV was off.
    this.device.on('state:update', (prop) => {
      if (prop === 'power') {
        this.lastUpdate = 0;
      }
    });
  }

  public get isAvailable(): boolean {
    return this.manager.isAvailable && !!this.deviceId;
  }

  private send<T>(config: SmartThingsRequestConfig): Promise<T> {
    if (!this.isAvailable) {
      return Promise.reject(new SmartThingsNotAvailable());
    }

    return this.manager.send<T>(config);
  }

  private command({ component = 'main', ...rest }: SmartThingsCommand): Promise<void> {
    return this.send({
      endpoint: this.apiCommandUrl,
      commands: { component, ...rest },
    });
  }

  private refresh(): Promise<void> {
    return this.command({ capability: 'refresh', command: 'refresh' });
  }

  // Counts as a read: one right after the command could still get the old value from the TV and keep it for a minute.
  private keep(changes: Partial<SmartThingsClientState>): void {
    this.state = { ...this.state, ...changes };
    this.lastCommand = Date.now();
    this.lastUpdate = Date.now();
  }

  public async getStatus(): Promise<SmartThingsClientState> {
    if (!this.isAvailable) {
      return this.state;
    }

    if (Date.now() - this.lastUpdate < STATUS_INTERVAL) {
      return this.state;
    }

    if (this.updatePromise) {
      return this.updatePromise;
    }

    this.updatePromise = (async () => {
      const startedAt = Date.now();

      try {
        await this.refresh();
        const response = await this.send<SmartThingsDeviceStatus>({ endpoint: this.apiStatusUrl });

        // A command sent while this read was running changed the TV after the status was taken.
        if (this.lastCommand >= startedAt) {
          return this.state;
        }

        const main = response.components?.main;
        const mediaInputSource = main?.['samsungvd.mediaInputSource'] || main?.mediaInputSource;
        const pictureModeSource = main?.['custom.picturemode'];
        const pictureModes = pictureModeSource?.supportedPictureModesMap?.value;
        const soundModeSource = main?.['custom.soundmode'];
        const soundModes = soundModeSource?.supportedSoundModesMap?.value;

        this.lastUpdate = Date.now();
        this.pictureModes = Array.isArray(pictureModes) ? pictureModes : [];
        this.soundModes = Array.isArray(soundModes) ? soundModes : [];

        this.state = {
          tvChannel: parseStateValue(main?.tvChannel?.tvChannel),
          tvChannelName: parseStateValue(main?.tvChannel?.tvChannelName),
          inputSource: parseStateValue(mediaInputSource?.inputSource),
          pictureMode: parseStateValue(pictureModeSource?.pictureMode),
          soundMode: parseStateValue(soundModeSource?.soundMode),
        };
      } catch (error: any) {
        // A failed read waits like a successful one, instead of being sent and logged again on every poll.
        this.lastUpdate = Date.now();

        if (error.cause?.status === 403) {
          // The TV is no longer in the SmartThings account, for example while it is removed and added again.
          this.device.log.warn('[SmartThings] SmartThings no longer gives access to this TV. Check if it is still available in the SmartThings app.');
        } else if (this.isAvailable) {
          this.device.log.error(`[SmartThings] Error updating status for device ${this.device.config.name}`, error);
        } else {
          // Rejected authorization and 402 make SmartThings unavailable, and the manager already logged why.
          this.device.log.debug(`[SmartThings] Error updating status for device ${this.device.config.name}: ${error.message}`);
        }
      } finally {
        this.updatePromise = null;
      }

      return this.state;
    })();

    return this.updatePromise;
  }

  public async getInputSource(): Promise<string | null> {
    if (!this.isAvailable) {
      return null;
    }

    await this.getStatus();

    const { inputSource, tvChannelName, tvChannel } = this.state;

    if (!inputSource) {
      return null;
    }

    // It's an application if the tvChannelName includes a dot
    if (tvChannelName?.includes('.')) {
      return null;
    }

    // A tuner with no channel is not a selectable input.
    if (!tvChannel && (inputSource === 'dtv' || inputSource === 'digitalTv')) {
      return null;
    }

    return inputSource;
  }

  public async getPictureMode(): Promise<string | null> {
    if (!this.isAvailable) {
      return null;
    }

    await this.getStatus();

    return this.pictureModes.find((mode) => mode.name === this.state.pictureMode)?.id || this.state.pictureMode;
  }

  public async getSoundMode(): Promise<string | null> {
    if (!this.isAvailable) {
      return null;
    }

    await this.getStatus();

    return this.soundModes.find((mode) => mode.name === this.state.soundMode)?.id || this.state.soundMode;
  }

  public async getTvChannel(): Promise<string | null> {
    if (!this.isAvailable) {
      return null;
    }

    await this.getStatus();

    const { inputSource, tvChannelName, tvChannel } = this.state;

    // It's an application if the tvChannelName includes a dot
    if (tvChannelName?.includes('.')) {
      return null;
    }

    if (inputSource !== 'dtv' && inputSource !== 'digitalTv') {
      return null;
    }

    return tvChannel;
  }

  public setPower(value: boolean): Promise<void> {
    return this.command({ capability: 'switch', command: value ? 'on' : 'off' });
  }

  public async setInputSource(value: string): Promise<void> {
    await this.command({ capability: 'samsungvd.mediaInputSource', command: 'setInputSource', arguments: [value] });

    // The tuner's channel comes with the next read, and without one the tuner would not count as the selected input.
    this.keep({ inputSource: value, tvChannel: this.state.tvChannel || 'unknown', tvChannelName: null });
  }

  public async setPictureMode(value: string): Promise<void> {
    const pictureMode = this.pictureModes.find((mode) => mode.id === value)?.name || value;

    await this.command({ capability: 'custom.picturemode', command: 'setPictureMode', arguments: [pictureMode] });
    this.keep({ pictureMode });
  }

  public async setSoundMode(value: string): Promise<void> {
    const soundMode = this.soundModes.find((mode) => mode.id === value)?.name || value;

    await this.command({ capability: 'custom.soundmode', command: 'setSoundMode', arguments: [soundMode] });
    this.keep({ soundMode });
  }

  public async setTvChannel(value: string | number): Promise<void> {
    await this.command({ capability: 'tvChannel', command: 'setTvChannel', arguments: [value + ''] });

    // Changing the channel moves the TV to the tuner.
    this.keep({ inputSource: 'dtv', tvChannel: value + '', tvChannelName: null });
  }
}

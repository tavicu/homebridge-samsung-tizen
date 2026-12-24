import { promises as fs } from 'fs';
import { Buffer } from 'node:buffer';
import path from 'path';
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';
import { SsdpListener } from '../dist/lib/ssdp.js';

class PluginUiServer extends HomebridgePluginUiServer {
  #storagePath;
  #appsPath;
  #backupDir;
  #discovery;

  constructor() {
    super();

    this.#storagePath = path.join(this.homebridgeStoragePath, 'accessories', 'samsung-tizen.json');
    this.#appsPath = path.join(this.homebridgeStoragePath, 'accessories', 'samsung-tizen-apps.json');
    this.#backupDir = path.join(this.homebridgeStoragePath, 'backups', 'samsung-tizen');

    this.onRequest('/smartthings/auth-url', this.stAuthUrl.bind(this));
    this.onRequest('/smartthings/auth-token', this.stAuthToken.bind(this));
    this.onRequest('/smartthings/save-token', this.stSaveToken.bind(this));
    this.onRequest('/smartthings/get-token', this.stGetToken.bind(this));
    this.onRequest('/smartthings/disconnect', this.stDisconnect.bind(this));
    this.onRequest('/smartthings/get-devices', this.stGetDevices.bind(this));
    this.onRequest('/smartthings/get-device-status', this.stGetDeviceStatus.bind(this));
    this.onRequest('/device/get-info', this.deviceGetInfo.bind(this));
    this.onRequest('/device/get-apps', this.deviceGetApps.bind(this));
    this.onRequest('/device/discover', this.deviceDiscover.bind(this));

    this.ready();
  }

  async stAuthUrl(config) {
    const { clientId, clientSecret, redirectUrl } = config;

    if (!clientId || !clientSecret) {
      throw new Error('Client ID and client secret are required');
    }

    const query = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: this.#resolveRedirectUrl(redirectUrl),
      scope: 'r:devices:* x:devices:*',
    });

    // URLSearchParams writes spaces as "+"; keep "%20", which is what SmartThings has always received here.
    return `https://api.smartthings.com/oauth/authorize?${query.toString().replaceAll('+', '%20')}`;
  }

  async stAuthToken(config) {
    const { clientId, clientSecret, authorizationCode, redirectUrl } = config;

    if (!clientId || !clientSecret || !authorizationCode) {
      throw new Error('Client ID, client secret, and authorization code are required');
    }

    const resolvedRedirectUrl = this.#resolveRedirectUrl(redirectUrl);
    const credentialsBase64 = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: authorizationCode,
      redirect_uri: resolvedRedirectUrl,
    });

    const response = await fetch('https://api.smartthings.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${credentialsBase64}`,
      },
      body: body.toString(),
    });

    // A rejected code comes back as a JSON error, which the wizard shows; anything else means SmartThings is not answering properly.
    const data = await response.json().catch(() => null);

    if (!data || (!response.ok && !data.error)) {
      throw new Error(`SmartThings answered with HTTP ${response.status}. Try again in a moment.`);
    }

    return data;
  }

  async stSaveToken(data) {
    return this.#patchStoredData({
      smartthings: {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + data.expires_in * 1000,
      },
    });
  }

  async stGetToken() {
    const { apiKey, clientId, clientSecret } = await this.#readPluginConfig();
    const storedData = await this.#readStoredData();
    const stData = storedData?.smartthings;

    // Same order as the plugin: a saved authorization wins, but only while the config has the app it belongs to.
    if (apiKey && !(clientId && clientSecret && stData?.accessToken)) {
      return { accessToken: apiKey, isApiKey: true };
    }

    return Object.keys(stData || {}).length ? stData : null;
  }

  async stDisconnect() {
    await this.#patchStoredData({ smartthings: undefined });

    return null;
  }

  async stGetDevices() {
    const stData = await this.stGetToken();

    if (!stData?.accessToken) {
      return [];
    }

    try {
      const response = await fetch('https://api.smartthings.com/v1/devices', {
        headers: { Authorization: `Bearer ${stData.accessToken}` },
      });

      const data = await response.json();
      const tvCapabilities = ['tvChannel', 'samsungvd.mediaInputSource', 'custom.picturemode'];

      return (data.items || [])
        .filter((item) => item.components?.some((component) => component.capabilities?.some((capability) => tvCapabilities.includes(capability.id))))
        .map((item) => ({ deviceId: item.deviceId, name: item.label || item.name }));
    } catch {
      return [];
    }
  }

  async stGetDeviceStatus({ deviceId } = {}) {
    const stData = await this.stGetToken();

    if (!stData?.accessToken || !deviceId) {
      return {};
    }

    try {
      const response = await fetch(`https://api.smartthings.com/v1/devices/${encodeURIComponent(deviceId)}/status`, {
        headers: { Authorization: `Bearer ${stData.accessToken}` },
      });

      const data = await response.json();

      const main = data.components?.main;
      const mediaInputSource = main?.['samsungvd.mediaInputSource'] || {};
      const pictureModeSource = main?.['custom.picturemode'] || {};
      const soundModeSource = main?.['custom.soundmode'] || {};

      return {
        supportedInputSourcesMap: mediaInputSource.supportedInputSourcesMap?.value ?? null,
        supportedPictureModesMap: pictureModeSource.supportedPictureModesMap?.value ?? null,
        supportedSoundModesMap: soundModeSource.supportedSoundModesMap?.value ?? null,
      };
    } catch {
      return {};
    }
  }

  async deviceGetInfo({ ip } = {}) {
    try {
      const response = await fetch(`http://${ip}:8001/api/v2/`, {
        signal: AbortSignal.timeout(3000),
        redirect: 'error',
      });

      if (!response.ok) {
        return { reachable: false };
      }

      const data = await response.json().catch(() => null);

      return {
        reachable: true,
        mac: data?.device?.wifiMac || null,
        tokenSupport: data?.device?.TokenAuthSupport === 'true',
        name: data?.device?.name?.replace(/^\[TV\]\s*/, '') || null,
        model: data?.device?.modelName || null,
      };
    } catch {
      return { reachable: false };
    }
  }

  async deviceDiscover() {
    // A second request while a search is running waits for that one instead of opening another listener.
    this.#discovery ??= this.#discover().finally(() => {
      this.#discovery = undefined;
    });

    return this.#discovery;
  }

  async deviceGetApps({ mac } = {}) {
    try {
      const data = await this.#readStoredData(this.#appsPath);
      const apps = data[mac.trim().toLowerCase()];

      return Array.isArray(apps) ? apps.toSorted((a, b) => a.name.localeCompare(b.name)) : [];
    } catch {
      return [];
    }
  }

  async #discover() {
    // Older TVs announce RemoteControlReceiver, newer ones only the RenderingControl service the plugin uses for the volume.
    // RenderingControl alone is not enough: on older TVs the media renderer that has it restarts every few seconds and can miss a search.
    const targets = ['urn:samsung.com:device:RemoteControlReceiver:1', 'urn:schemas-upnp-org:service:RenderingControl:1'];

    // Only searches, so port 1900 stays free for Homebridge.
    const listener = new SsdpListener({ notifications: false });
    const probes = new Map();

    const probe = async (ip) => {
      const { reachable, name, model, mac, tokenSupport } = await this.deviceGetInfo({ ip });

      // A device that does not answer on the Tizen API is not a TV this plugin can control.
      if (!reachable) {
        return null;
      }

      const device = { ip, name, model, mac, tokenSupport };

      // Sent to the UI right away, so the TV shows up while the search is still running.
      this.pushEvent('device:found', device);

      return device;
    };

    // Other media players answer for RenderingControl too, so only devices that name Samsung in their SERVER header are asked for their info, once per IP.
    // SSDP gives no name or MAC address.
    listener.on('found', (headers, { address }) => {
      if (targets.includes(headers.ST) && /samsung/i.test(headers.SERVER || '') && !probes.has(address)) {
        probes.set(address, probe(address));
      }
    });

    listener.on('ready', () => targets.forEach((target) => listener.search(target)));

    // Devices answer within the 2 seconds the search allows them (MX), there is no message that says all of them did.
    try {
      listener.start();
      await new Promise((resolve) => setTimeout(resolve, 1000 * 3));
    } finally {
      listener.close();
    }

    const devices = await Promise.all(probes.values());

    return devices.filter(Boolean);
  }

  #resolveRedirectUrl(redirectUrl) {
    if (typeof redirectUrl === 'string' && redirectUrl.trim()) {
      return redirectUrl.trim();
    }

    return 'https://tavicu.github.io/homebridge-samsung-tizen/token.html';
  }

  async #readPluginConfig() {
    try {
      const { platforms } = JSON.parse(await fs.readFile(this.homebridgeConfigPath, 'utf-8'));
      const config = platforms.find(({ platform }) => platform === 'SamsungTizen');

      // The plugin still accepts the v5 name.
      return { ...config, apiKey: config.apiKey || config.api_key };
    } catch {
      return {};
    }
  }

  async #readStoredData(filePath = this.#storagePath) {
    let raw;

    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {};
      }

      throw error;
    }

    try {
      const parsed = JSON.parse(raw);

      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Plugin storage file is not a valid JSON object');
      }

      return parsed;
    } catch (error) {
      error.code = 'EBADCACHE';
      throw error;
    }
  }

  async #patchStoredData(partial) {
    await fs.mkdir(path.dirname(this.#storagePath), { recursive: true });

    let storedData;

    try {
      storedData = await this.#readStoredData();
    } catch (error) {
      if (error.code !== 'EBADCACHE') {
        throw error;
      }

      // Unreadable content can never be merged and retrying will not fix it, so keep the
      // file aside for manual recovery instead of blocking the write on it.
      await fs.rename(this.#storagePath, `${this.#storagePath}.invalid.${Date.now()}`);
      storedData = {};
    }

    const nextData = Object.fromEntries(Object.entries({ ...storedData, ...partial }).filter(([, value]) => value !== undefined));
    const tmpPath = `${this.#storagePath}.tmp`;

    try {
      await this.#backupStoredData();

      await fs.writeFile(tmpPath, JSON.stringify(nextData, null, 2), 'utf-8');
      await fs.rename(tmpPath, this.#storagePath);
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }

    return nextData;
  }

  async #backupStoredData() {
    try {
      await fs.mkdir(this.#backupDir, { recursive: true });

      const backupPath = path.join(this.#backupDir, `${path.basename(this.#storagePath)}.${Date.now()}`);
      await fs.copyFile(this.#storagePath, backupPath);

      await this.#pruneStoredBackups();
    } catch {
      // Backups are best-effort and should never block writing the actual data.
    }
  }

  async #pruneStoredBackups() {
    const maxBackups = 10;
    const prefix = `${path.basename(this.#storagePath)}.`;
    const entries = await fs.readdir(this.#backupDir);

    const backups = entries.filter((entry) => entry.startsWith(prefix)).sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
    const outdated = backups.slice(0, Math.max(0, backups.length - maxBackups));

    await Promise.all(outdated.map((entry) => fs.unlink(path.join(this.#backupDir, entry)).catch(() => {})));
  }
}

new PluginUiServer();

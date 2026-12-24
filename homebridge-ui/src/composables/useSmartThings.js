import { computed, ref } from 'vue';
import { useCache } from './useCache';
import { useHomebridge } from './useHomebridge';

const deviceCache = useCache();

const smartthings = ref(null);
const isLoading = ref(false);
let loaded = false;

export function useSmartThings() {
  const { serverRequest } = useHomebridge();

  async function getAuthUrl(credentials) {
    return serverRequest('/smartthings/auth-url', credentials);
  }

  async function getAuthToken(payload) {
    return serverRequest('/smartthings/auth-token', payload);
  }

  async function getToken() {
    // Only the first load shows a spinner; later ones refresh the known status in place.
    isLoading.value = !loaded;

    try {
      smartthings.value = await serverRequest('/smartthings/get-token');
    } catch {
      smartthings.value = null;
    } finally {
      isLoading.value = false;
      loaded = true;
    }
  }

  async function saveToken(token) {
    deviceCache.clear();
    return serverRequest('/smartthings/save-token', token);
  }

  async function disconnect() {
    await serverRequest('/smartthings/disconnect');
    smartthings.value = null;
    deviceCache.clear();
  }

  async function getDevices() {
    return deviceCache.get('st:devices', () => serverRequest('/smartthings/get-devices'));
  }

  async function getDeviceStatus(deviceId) {
    if (!deviceId) {
      return {};
    }

    return deviceCache.get(`st:${deviceId}`, () => serverRequest('/smartthings/get-device-status', { deviceId }));
  }

  async function getInputSources(deviceId) {
    const deviceStatus = await getDeviceStatus(deviceId);
    return Array.isArray(deviceStatus?.supportedInputSourcesMap) ? deviceStatus.supportedInputSourcesMap : [];
  }

  async function getPictureModes(deviceId) {
    const deviceStatus = await getDeviceStatus(deviceId);
    return Array.isArray(deviceStatus?.supportedPictureModesMap) ? deviceStatus.supportedPictureModesMap : [];
  }

  async function getSoundModes(deviceId) {
    const deviceStatus = await getDeviceStatus(deviceId);
    return Array.isArray(deviceStatus?.supportedSoundModesMap) ? deviceStatus.supportedSoundModesMap : [];
  }

  const isApiKey = computed(() => Boolean(smartthings.value?.isApiKey));

  const status = computed(() => {
    if (!smartthings.value) {
      return 'disconnected';
    }

    // It has no expiration date to check: if SmartThings rejects it, the plugin writes that in the log.
    if (isApiKey.value) {
      return 'connected';
    }

    if (!smartthings.value.expiresAt || smartthings.value.expiresAt <= Date.now()) {
      return 'expired';
    }

    return 'connected';
  });

  return {
    isLoading,
    isApiKey,
    status,
    getAuthUrl,
    getAuthToken,
    getToken,
    saveToken,
    disconnect,
    getDevices,
    getDeviceStatus,
    getInputSources,
    getPictureModes,
    getSoundModes,
  };
}

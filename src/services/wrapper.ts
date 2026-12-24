import type { Characteristic, CharacteristicValue, HAP, HAPStatus, Service } from 'homebridge';
import type { Device } from '../device/index.js';
import { IgnorableError } from '../errors.js';
import { race } from '../lib/tools.js';
import type { SamsungPlatform } from '../platform.js';
import { LinkedService } from '../types/index.js';

type AccessoryLike = {
  device: Device;
  platform: SamsungPlatform;
};

type HandleSetOptions = {
  errorMessage?: string;
  onError?: (error: unknown) => unknown;
};

export type CharacteristicRef = Parameters<Service['getCharacteristic']>[0];

export abstract class ServiceWrapper {
  public abstract service: LinkedService;

  protected device: Device;
  protected platform: SamsungPlatform;
  protected hap: HAP;
  protected characteristic: typeof Characteristic;

  constructor(accessory: AccessoryLike) {
    this.device = accessory.device;
    this.platform = accessory.platform;
    this.hap = accessory.platform.api.hap;
    this.characteristic = this.hap.Characteristic;
  }

  public async updateValue(): Promise<void> {}

  public async pollValue(): Promise<void> {}

  // Switch and Lightbulb do not list ConfiguredName, and HAP-NodeJS warns about a characteristic the service does not declare.
  protected withConfiguredName(service: Service, name: string): Service {
    service.addOptionalCharacteristic(this.characteristic.ConfiguredName);

    return service.setCharacteristic(this.characteristic.ConfiguredName, name);
  }

  protected handleUpdateValue(characteristic: CharacteristicRef, value: CharacteristicValue): void {
    if (this.service.getCharacteristic(characteristic)?.value === value) {
      return;
    }

    this.service.updateCharacteristic(characteristic, value);
  }

  protected throwStatusError(status: HAPStatus = this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE): never {
    throw new this.hap.HapStatusError(status);
  }

  protected async handleSet(action: Promise<unknown>, { errorMessage, onError }: HandleSetOptions): Promise<void> {
    try {
      await race(action);
    } catch (error) {
      if (error instanceof IgnorableError) {
        return;
      }

      if (onError?.(error)) {
        return;
      }

      this.device.log.error(errorMessage || error?.message || error);

      if (error.stack) {
        this.device.log.debug(error.stack);
      }

      this.throwStatusError();
    }
  }
}

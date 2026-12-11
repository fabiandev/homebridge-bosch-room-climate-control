import {Service, PlatformAccessory, CharacteristicValue, Logger} from 'homebridge';

import * as packageJson from './package.json';
import {BoschRoomClimateControlPlatform} from './platform';
import {errorMessage, pretty} from './utils';

import {BoschUserDefinedState} from './types';
import {BoschUserDefinedStateLongPollingResult} from './types/BoschUserDefinedStateLongPollingResult';

export type AccessoryState = {
  available: boolean;
  deviceState: boolean;
};

export class BoschUserDefinedStateSwitch {

  private readonly state: AccessoryState;

  public get type(): typeof Service.Switch {
    return this.platform.Service.Switch;
  }

  public get service(): Service {
    return this.platformAccessory.getService(this.type) || this.platformAccessory.addService(this.type);
  }

  constructor(
    readonly platform: BoschRoomClimateControlPlatform,
    readonly platformAccessory: PlatformAccessory<BoschUserDefinedState>,
  ) {
    this.log.info('Creating accessory...');

    // the context comes from the list of user defined states (or a long polling event), which includes the state,
    // so there is no need to fetch every single state from the BSHC
    this.state = {
      available: true,
      deviceState: platformAccessory.context.state === true,
    };

    this.platformAccessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'BOSCH')
      .setCharacteristic(this.platform.Characteristic.Model, 'User Defined State')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, platformAccessory.context.id)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, packageJson.version);

    this.log.info('Registering characteristic handlers...');

    this.service.getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.handleOnGet.bind(this))
      .onSet(this.handleOnSet.bind(this));

    this.updateCharacteristics(this.getLocalState());
  }

  public dispose(): void {
    this.log.info('Disposing accessory...');
  }

  public getLocalState(): AccessoryState {
    return {...this.state};
  }

  public setUnavailable(): void {
    this.log.warn('Setting accessory to unavailable...');

    this.state.available = false;

    this.service.updateCharacteristic(
      this.platform.Characteristic.On,
      new Error('Current state unavailable'),
    );
  }

  /**
   * Updates the switch from a long polling event or from a sync of all user defined states.
   */
  public onBoschEvent(userDefinedState: BoschUserDefinedState | BoschUserDefinedStateLongPollingResult): void {
    try {
      if (typeof userDefinedState.state !== 'boolean') {
        this.log.debug(`Ignoring event without state for ${userDefinedState.id}`);
        return;
      }

      this.state.available = true;
      this.state.deviceState = userDefinedState.state;
      this.updateCharacteristics(this.getLocalState());
    } catch (e) {
      this.log.warn(`Could not handle event: ${errorMessage(e)}`);
      this.setUnavailable();
    }
  }

  private updateCharacteristics(state: AccessoryState) {
    this.log.debug('Attempting to update characteristic with state...');
    this.log.debug(pretty(state));

    if (state.deviceState !== this.service.getCharacteristic(this.platform.Characteristic.On).value) {
      this.log.debug(`Updating user defined state switch to ${state.deviceState}...`);
      this.service.updateCharacteristic(this.platform.Characteristic.On, state.deviceState);
    }
  }

  private async handleOnGet(): Promise<boolean> {
    this.throwErrorIfUnavailable();

    this.log.debug(`Getting current state of ${this.platformAccessory.context.name}...`);

    return this.state.deviceState;
  }

  private async handleOnSet(value: CharacteristicValue): Promise<void> {
    this.throwErrorIfUnavailable();

    const targetState = value === true || value === 1;

    this.log.debug(`Setting user defined state ${this.platformAccessory.context.name} to ${targetState}...`);

    await this.platform.enqueue(async () => {
      try {
        await this.platform.bshcApi.setUserDefinedState(this.platformAccessory.context.id, targetState);
      } catch (e) {
        throw this.platform.toHapStatusError(e, this.log);
      }
    });

    // only after the BSHC accepted the change, so that a failed request does not leave a wrong local state
    this.state.deviceState = targetState;
  }

  private throwErrorIfUnavailable() {
    if (this.state.available) {
      return;
    }

    this.log.warn('Accessory not available');

    throw new this.platform.api.hap.HapStatusError(
      this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  }

  private get log(): Logger {
    const prefix = `[${this.platformAccessory.displayName}]`;

    const logger = (method: string) => {
      return (message: string, ...parameters: any[]) => {
        return this.platform.log[method](`${prefix} ${message}`, ...parameters);
      };
    };

    return {
      debug: logger('debug'),
      info: logger('info'),
      warn: logger('warn'),
      log: logger('log'),
      success: logger('success'),
      error: logger('error'),
      prefix: `${this.platform.log.prefix} ${prefix}`,
    };
  }
}

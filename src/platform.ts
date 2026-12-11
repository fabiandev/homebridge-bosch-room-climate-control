import * as fs from 'fs';
import {
  API,
  APIEvent,
  Categories,
  Characteristic,
  DynamicPlatformPlugin,
  HAPStatus,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import {BoschSmartHomeBridgeBuilder, BshbError, BshbErrorType, BshbUtils} from 'bosch-smart-home-bridge';
import PQueue from 'p-queue';

import {PLATFORM_NAME, PLUGIN_NAME} from './settings';
import {BoschRoomClimateControlAccessory} from './accessory';
import {errorMessage, isQueueTimeoutError, isTransientBshcError, pretty, sanitizeName} from './utils';

import {
  AccessoryContext,
  BoschDevice,
  BoschDeviceServiceData,
  BoschRoom,
  BoschServiceId,
  BoschUserDefinedState,
  isBoschDeviceServiceData,
} from './types';
import {BshcApi} from './bshcApi';
import {BoschUserDefinedStateSwitch} from './stateSwitch';
import {
  BoschUserDefinedStateLongPollingResult,
  isUserDefinedStateLongPollingResult,
} from './types/BoschUserDefinedStateLongPollingResult';

export type ConfigSchema = {
  host: string;
  systemPassword: string;
  stateSyncFrequency: number;
  accessorySyncFrequency: number;
  clientName: string;
  clientId: string;
  clientCert: string;
  clientKey: string;
  disableVerboseLogs: boolean;
  enableUserDefinedStates: boolean;
  disableClimateControls: boolean;
  startupRetries: number;
  startupRetryInterval: number;
};

const DEFAULT_STARTUP_RETRIES = 5;
const DEFAULT_STARTUP_RETRY_INTERVAL_MINUTES = 5;
// keep the timeout below setTimeout's maximum of ~24.8 days
const MAX_STARTUP_RETRY_INTERVAL_MINUTES = 24 * 60;
const LONG_POLLING_MIN_RETRY_DELAY_MS = 5_000;
const LONG_POLLING_MAX_RETRY_DELAY_MS = 5 * 60 * 1000;

export class BoschRoomClimateControlPlatform implements DynamicPlatformPlugin {
  private timeoutId?: NodeJS.Timeout;

  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  // The timeout must be longer than the library's request timeout (5s), as some tasks make more than one request.
  // Throw on timeout, otherwise a timed out task resolves with undefined, i.e. reports success to HomeKit.
  public readonly queue = new PQueue({concurrency: 1, timeout: 15_000, throwOnTimeout: true});

  public bshcApi!: BshcApi;

  private readonly controllers: BoschRoomClimateControlAccessory[] = [];
  private readonly accessories: PlatformAccessory<AccessoryContext>[] = [];
  // user-defined states from Bosch, mirrored as switches in Homekit
  private readonly switches: BoschUserDefinedStateSwitch[] = [];
  private readonly userDefinedStates: PlatformAccessory<BoschUserDefinedState>[] = [];
  // cached accessories that do not belong to any feature of this plugin
  private readonly unknownAccessories: PlatformAccessory[] = [];

  private longPollingId: string | null = null;
  private longPollingRetryTimeoutId: NodeJS.Timeout | null = null;
  private longPollingRetryDelayMs = LONG_POLLING_MIN_RETRY_DELAY_MS;
  private longPollingStartedBefore = false;

  private startupRetryTimeoutId: NodeJS.Timeout | null = null;
  private startupRetries = DEFAULT_STARTUP_RETRIES;
  private startupRetryIntervalMinutes = DEFAULT_STARTUP_RETRY_INTERVAL_MINUTES;
  private shuttingDown = false;

  private clientName!: string;
  private clientId!: string;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      this.removeUnknownAccessories();

      if (this.config.host == null) {
        this.log.warn('Plugin configuration incomplete:');
        this.log.warn('Provide the host name (IP Address) of the Bosch Smart Home Controller');
        return;
      }

      if (!this.isConfigured('clientCert') && !this.isConfigured('systemPassword')) {
        this.log.warn('Plugin configuration incomplete:');
        this.log.warn('Either a SSL key pair or the system password is required. Please configure and restart the plugin.');
        return;
      }

      if (this.isConfigured('clientCert') && !this.isConfigured('clientKey')) {
        this.log.warn('Plugin configuration incomplete:');
        this.log.warn('A private key must be provided alongside a client certificate. Please configure and restart the plugin.');
        return;
      }

      try {
        this.initializeBoschSmartHomeBridge();
      } catch (e) {
        this.log.error(`Could not initialize Bosch Smart Home bridge: ${errorMessage(e)}`);
        return;
      }

      this.startupRetries = this.getIntegerConfig('startupRetries', DEFAULT_STARTUP_RETRIES, 0, 1000);
      this.startupRetryIntervalMinutes = this.getIntegerConfig(
        'startupRetryInterval', DEFAULT_STARTUP_RETRY_INTERVAL_MINUTES, 1, MAX_STARTUP_RETRY_INTERVAL_MINUTES,
      );

      // Never let an error escape from here: an unhandled rejection would kill the (child) bridge,
      // and Homebridge stops restarting it after a few attempts, e.g. while the BSHC installs an update.
      void this.startWithRetries(1);
    });

    api.on(APIEvent.SHUTDOWN, () => {
      this.shuttingDown = true;

      if (this.startupRetryTimeoutId != null) {
        clearTimeout(this.startupRetryTimeoutId);
        this.startupRetryTimeoutId = null;
      }

      if (this.longPollingRetryTimeoutId != null) {
        clearTimeout(this.longPollingRetryTimeoutId);
        this.longPollingRetryTimeoutId = null;
      }

      void this.stopLongPolling();
      this.stopPeriodicAccessorySync();

      this.controllers.forEach(accessory => {
        accessory.dispose();
      });
      this.switches.forEach(switchAcc => {
        switchAcc.dispose();
      });
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    const context = accessory.context as Partial<AccessoryContext & BoschUserDefinedState>;

    if (context.device != null) {
      this.accessories.push(accessory as PlatformAccessory<AccessoryContext>);
    } else if (context['@type'] === BoschServiceId.UserDefinedState) {
      this.userDefinedStates.push(accessory as PlatformAccessory<BoschUserDefinedState>);
    } else {
      this.log.warn(`Restoring unknown accessory ${accessory.displayName}, it will be removed`);
      this.unknownAccessories.push(accessory);
    }
  }

  private removeUnknownAccessories(): void {
    if (this.unknownAccessories.length === 0) {
      return;
    }

    this.log.info(`Removing ${this.unknownAccessories.length} unknown accessories...`);
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.unknownAccessories);
    this.unknownAccessories.length = 0;
  }

  /**
   * Runs a BSHC call in the queue. A queue timeout is turned into a HAP "operation timed out" error.
   */
  public async enqueue<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await this.queue.add(task) as T;
    } catch (e) {
      if (isQueueTimeoutError(e)) {
        throw new this.api.hap.HapStatusError(HAPStatus.OPERATION_TIMED_OUT);
      }

      throw e;
    }
  }

  /**
   * Maps an error of a BSHC call to an error for HomeKit.
   */
  public toHapStatusError(error: unknown, log: Logger = this.log): Error {
    if (error instanceof this.api.hap.HapStatusError) {
      return error;
    }

    log.error(errorMessage(error));

    const status = error instanceof BshbError && error.errorType === BshbErrorType.TIMEOUT ?
      HAPStatus.OPERATION_TIMED_OUT :
      HAPStatus.SERVICE_COMMUNICATION_FAILURE;

    return new this.api.hap.HapStatusError(status);
  }

  /**
   * Runs the startup, and retries it if it fails, e.g. because the BSHC is not reachable.
   * Never rejects.
   */
  private async startWithRetries(attempt: number): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    const maxAttempts = this.startupRetries + 1;
    const intervalMinutes = this.startupRetryIntervalMinutes;

    try {
      await this.startup();

      if (attempt > 1) {
        this.log.info(`Startup succeeded in attempt ${attempt} of ${maxAttempts}`);
      }
    } catch (e) {
      if (this.shuttingDown) {
        return;
      }

      if (attempt >= maxAttempts) {
        this.log.error(
          `Startup failed in attempt ${attempt} of ${maxAttempts}, giving up: ${errorMessage(e)}. ` +
          'Restart the plugin once the Bosch Smart Home Controller is reachable again.',
        );
        return;
      }

      this.log.warn(
        `Startup failed in attempt ${attempt} of ${maxAttempts}: ${errorMessage(e)}. ` +
        `Retrying in ${intervalMinutes} minute(s)...`,
      );

      this.startupRetryTimeoutId = setTimeout(() => {
        this.startupRetryTimeoutId = null;
        void this.startWithRetries(attempt + 1);
      }, intervalMinutes * 60 * 1000);
    }
  }

  /**
   * Connects to the BSHC and sets up all accessories. Safe to be called again if a previous call failed.
   */
  private async startup(): Promise<void> {
    // removing accessories of disabled features does not need the BSHC
    if (this.config.disableClimateControls) {
      await this.clearAccessories();
    }

    if (!this.config.enableUserDefinedStates) {
      await this.clearStates();
    }

    await this.connect();
    this.throwIfShuttingDown();

    if (!this.config.disableClimateControls) {
      await this.syncAccessories(true);
      this.throwIfShuttingDown();
    }

    if (this.config.enableUserDefinedStates) {
      await this.syncStates(true);
      this.throwIfShuttingDown();
    }

    if (!this.config.disableClimateControls || this.config.enableUserDefinedStates) {
      this.log.info('Starting long polling...');
      // retries on its own, so it does not need to fail the startup
      void this.startLongPolling();

      this.log.info('Starting periodic accessory updates...');
      this.startPeriodicAccessorySync();
    }
  }

  private throwIfShuttingDown(): void {
    if (this.shuttingDown) {
      throw new Error('Shutting down');
    }
  }

  /**
   * Ensures that the BSHC is reachable and the client is paired.
   *
   * The library's pairIfNeeded() treats every failing connection check as "not paired" and starts pairing,
   * which can never succeed while the BSHC is e.g. rebooting. Hence, transient errors are thrown here instead,
   * so that the startup is retried later.
   */
  private async connect(): Promise<void> {
    try {
      await this.bshcApi.checkConnection();
      this.log.info('Connected to Bosch Smart Home Controller');
      return;
    } catch (e) {
      if (isTransientBshcError(e)) {
        throw e;
      }

      this.log.info(`Connection check failed (${errorMessage(e)}), attempting to pair...`);
    }

    await this.bshcApi.pair(this.clientName, this.clientId, this.config.systemPassword);
  }

  private getIntegerConfig(key: keyof ConfigSchema, defaultValue: number, min: number, max: number): number {
    const value = Math.floor(Number(this.config[key] ?? defaultValue));

    if (!Number.isFinite(value) || value < min || value > max) {
      this.log.warn(`Invalid value for ${key}: ${this.config[key]} (allowed: ${min} - ${max}), using ${defaultValue}`);
      return defaultValue;
    }

    return value;
  }

  private initializeBoschSmartHomeBridge(): void {
    this.log.info('Initializing Bosch Smart Home bridge...');

    const certificate = this.isConfigured('clientCert') ? {
      cert: '-----BEGIN CERTIFICATE-----\r\n' + this.config.clientCert + '\r\n-----END CERTIFICATE-----\r\n',
      private: '-----BEGIN RSA PRIVATE KEY-----\r\n' + this.config.clientKey + '\r\n-----END RSA PRIVATE KEY-----\r\n',
    } : BshbUtils.generateClientCertificate();

    const bshb = BoschSmartHomeBridgeBuilder.builder()
      .withHost(this.config.host)
      .withClientCert(certificate.cert)
      .withClientPrivateKey(certificate.private)
      .withLogger({
        fine: this.config.disableVerboseLogs ?
          () => {
          } :
          this.log.debug.bind(this.log),
        debug: this.log.debug.bind(this.log),
        info: this.log.info.bind(this.log),
        warn: this.log.warn.bind(this.log),
        error: this.log.error.bind(this.log),
      })
      .build();

    this.bshcApi = new BshcApi(bshb);

    this.clientName = this.config.clientName ?? PLUGIN_NAME;
    this.clientId = this.config.clientId ?? BshbUtils.generateIdentifier();

    this.updateConfig({
      certificate,
      clientId: this.clientId,
      clientName: this.clientName,
    });
  }

  private updateConfig(config: {
    certificate: { cert: string; private: string };
    clientId: string;
    clientName: string;
  }): void {
    this.log.info('Loading platform config...');

    const configPath = this.api.user.configPath();

    if (this.isConfigured('clientCert') && this.isConfigured('clientId') && this.isConfigured('clientName')) {
      // nothing to persist; do not touch the config file
      return;
    }

    let configJson;
    try {
      configJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      this.log.warn(`Could not load config file ${configPath}: ${errorMessage(e)}`);
      return;
    }

    const platformId = Array.isArray(configJson?.platforms) ?
      configJson.platforms.findIndex(platform => {
        return platform.platform === PLATFORM_NAME || platform.platform === `${PLUGIN_NAME}.${PLATFORM_NAME}`;
      }) :
      -1;

    if (platformId < 0) {
      this.log.warn(`No platform ${PLATFORM_NAME} found in config file ${configPath}`);
      return;
    }

    if (!this.isConfigured('clientCert')) {
      this.log.info('Updating platform config with key pair...');

      configJson.platforms[platformId].clientCert = config.certificate.cert
        .replace('-----BEGIN CERTIFICATE-----', '')
        .replace('-----END CERTIFICATE-----', '')
        .replaceAll('\r', '')
        .replaceAll('\n', '');

      configJson.platforms[platformId].clientKey = config.certificate.private
        .replace('-----BEGIN RSA PRIVATE KEY-----', '')
        .replace('-----END RSA PRIVATE KEY-----', '')
        .replaceAll('\r', '')
        .replaceAll('\n', '');
    }

    if (!this.isConfigured('clientId')) {
      this.log.info('Updating platform config with clientId...');

      configJson.platforms[platformId].clientId = config.clientId;
    }

    if (!this.isConfigured('clientName')) {
      this.log.info('Updating platform config with clientName...');
      configJson.platforms[platformId].clientName = config.clientName;
    }

    try {
      fs.writeFileSync(configPath, JSON.stringify(configJson, null, 4));
    } catch (e) {
      this.log.warn(`Could not update config file ${configPath}: ${errorMessage(e)}`);
    }
  }

  private async createRoomClimateAccessory(device: BoschDevice): Promise<void> {
    if (this.controllers.some(controller => controller.getDeviceContext().id === device.id)) {
      // e.g. created during a previous, failed startup attempt
      this.log.debug(`Accessory for device ID ${device.id} already exists`);
      return;
    }

    this.log.info(`Creating accessory for device ID ${device.id}...`);

    const uuid = this.api.hap.uuid.generate(device.serial);
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

    let room: BoschRoom;
    try {
      room = await this.bshcApi.getRoom(device.roomId);
    } catch (e) {
      this.log.warn(`Cannot add accessory for device ID ${device.id}, failed to fetch room: ${errorMessage(e)}`);
      return;
    }

    if (existingAccessory) {
      this.log.info(`Restoring accessory for device ID ${device.id} from cache...`);

      existingAccessory.context.device = device;
      existingAccessory.context.room = room;
      this.updateDisplayName(existingAccessory, this.getAccessoryDisplayName(room.name, device.name));

      this.api.updatePlatformAccessories([existingAccessory]);

      const controller = new BoschRoomClimateControlAccessory(this, existingAccessory);
      this.controllers.push(controller);

      return;
    }

    this.log.info(`Adding new accessory for device ID ${device.id}...`);

    const accessory = new this.api.platformAccessory<AccessoryContext>(
      this.getAccessoryDisplayName(room.name, device.name),
      uuid,
      Categories.THERMOSTAT,
    );

    accessory.context.device = device;
    accessory.context.room = room;

    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

    const controller = new BoschRoomClimateControlAccessory(this, accessory);
    this.controllers.push(controller);
    this.accessories.push(accessory);
  }

  private async createUserDefinedStateSwitch(userDefinedState: BoschUserDefinedState): Promise<void> {
    if (this.switches.some(stateSwitch => stateSwitch.platformAccessory.context.id === userDefinedState.id)) {
      // e.g. created during a previous, failed startup attempt
      this.log.debug(`Switch for user defined state ${userDefinedState.name} already exists`);
      return;
    }

    this.log.info(`Creating Switch for user defined state ${userDefinedState.name}...`);

    const uuid = this.api.hap.uuid.generate(userDefinedState.id);
    const existingSwitch = this.userDefinedStates.find(virtualSwitch => virtualSwitch.UUID === uuid);

    if (existingSwitch) {
      this.log.debug(`Restoring switch for user defined state ${existingSwitch.displayName} from cache...`);

      existingSwitch.context = userDefinedState;
      // omitting room, as we do not have one in the bosch controller for a state
      this.updateDisplayName(existingSwitch, this.getSwitchDisplayName(userDefinedState.name));

      this.api.updatePlatformAccessories([existingSwitch]);

      const userDefinedStateSwitch = new BoschUserDefinedStateSwitch(this, existingSwitch);
      this.switches.push(userDefinedStateSwitch);

      return;
    }

    this.log.info(`Adding new switch for user defined state ${userDefinedState.name}...`);

    const userDefinedStateSwitchAcc = new this.api.platformAccessory<BoschUserDefinedState>(
      this.getSwitchDisplayName(userDefinedState.name),
      uuid,
      Categories.SWITCH,
    );

    userDefinedStateSwitchAcc.context = userDefinedState;

    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [userDefinedStateSwitchAcc]);

    const userDefinedStateSwitch = new BoschUserDefinedStateSwitch(this, userDefinedStateSwitchAcc);
    this.switches.push(userDefinedStateSwitch);
    this.userDefinedStates.push(userDefinedStateSwitchAcc);
  }

  private getAccessoryDisplayName(roomName: string, deviceName: string): string {
    return sanitizeName(`${roomName ?? ''} ${deviceName ?? ''}`, 'Room Climate Control');
  }

  private getSwitchDisplayName(stateName: string): string {
    return sanitizeName(stateName, 'State');
  }

  private updateDisplayName(accessory: PlatformAccessory, name: string): void {
    if (accessory.displayName !== name) {
      this.log.info(`Renaming ${accessory.displayName} to ${name}`);
      accessory.updateDisplayName(name);
    }
  }

  private async removeAccessory(uuid: string): Promise<void> {
    this.log.info(`Attempting to remove accesspry with UUID ${uuid}...`);

    const accessory = this.accessories.find(accessory => accessory.UUID === uuid);

    if (accessory == null) {
      this.log.info(`Could not find accessory accessory UUID ${uuid} to remove`);
      return;
    }

    const controller = this.controllers.find(controller => {
      return controller.getDeviceContext().id === accessory.context.device.id;
    });

    if (controller != null) {
      controller.setUnavailable();
      controller.dispose();
      this.controllers.splice(this.controllers.indexOf(controller), 1);
    }

    this.log.info(`Removing accessory ${accessory.displayName}...`);

    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.splice(this.accessories.indexOf(accessory), 1);
  }

  private async removeState(uuid: string): Promise<void> {
    this.log.debug(`Attempting to remove state with UUID ${uuid}...`);

    const userDefinedState = this.userDefinedStates.find(accessory => accessory.UUID === uuid);

    if (userDefinedState == null) {
      this.log.warn(`Could not find state UUID ${uuid} to remove`);
      return;
    }

    const userDefinedStateSwitch = this.switches.find(userDefinedStateSwitch => {
      return userDefinedState.context.id === userDefinedStateSwitch.platformAccessory.context.id;
    });

    if (userDefinedStateSwitch != null) {
      userDefinedStateSwitch.setUnavailable();
      userDefinedStateSwitch.dispose();
      this.switches.splice(this.switches.indexOf(userDefinedStateSwitch), 1);
    }

    this.log.debug(`Removing state switch ${userDefinedState.displayName}...`);

    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [userDefinedState]);
    this.userDefinedStates.splice(this.userDefinedStates.indexOf(userDefinedState), 1);
  }

  /**
   * Fetches the room climate devices and adds, updates and removes accessories accordingly.
   *
   * @param throwOnError whether a failing request should be thrown (e.g. to retry the startup), or only logged
   */
  private async syncAccessories(throwOnError = false): Promise<void> {
    this.log.info('Syncing accessories...');

    let devices: BoschDevice[];
    try {
      devices = await this.enqueue(() => this.bshcApi.getRoomClimateDevices());
    } catch (e) {
      if (throwOnError) {
        throw e;
      }

      this.log.warn(`Could not sync accessories, trying again next time: ${errorMessage(e)}`);
      return;
    }

    if (devices.length === 0 && this.accessories.length > 0) {
      // the BSHC may return an empty list e.g. while it is still starting up; removing all accessories
      // would lose their HomeKit rooms, scenes and automations
      this.log.warn('Received no devices from BSHC, not removing any accessories');
      return;
    }

    this.log.debug('Recieved devices to sync');
    this.log.debug(pretty(devices));

    for (let i = this.accessories.length - 1; i >= 0; i--) {
      const accessory = this.accessories[i];
      const device = devices.find(device => device.id === accessory.context.device.id);

      if (device == null) {
        await this.removeAccessory(accessory.UUID);
      } else if (JSON.stringify(accessory.context.device) !== JSON.stringify(device)) {
        accessory.context.device = device;
        this.api.updatePlatformAccessories([accessory]);
      }
    }

    for (const device of devices) {
      const controller = this.controllers.find(controller => controller.getDeviceContext().id === device.id);

      if (controller == null) {
        await this.createRoomClimateAccessory(device);
      }
    }
  }

  /**
   * Fetches the user defined states and adds, updates and removes switches accordingly.
   *
   * @param throwOnError whether a failing request should be thrown (e.g. to retry the startup), or only logged
   */
  private async syncStates(throwOnError = false): Promise<void> {
    this.log.debug('Syncing user defined states...');

    let userDefinedStates: BoschUserDefinedState[];
    try {
      userDefinedStates = await this.enqueue(() => this.bshcApi.getUserDefinedStates());
    } catch (e) {
      if (throwOnError) {
        throw e;
      }

      this.log.warn(`Could not sync user defined states, trying again next time: ${errorMessage(e)}`);
      return;
    }

    if (userDefinedStates.length === 0 && this.userDefinedStates.length > 0) {
      // see syncAccessories()
      this.log.warn('Received no user defined states from BSHC, not removing any switches');
      return;
    }

    this.log.debug('Received user defined states to sync');
    this.log.debug(pretty(userDefinedStates));

    for (let i = this.userDefinedStates.length - 1; i >= 0; i--) {
      const userDefinedState = this.userDefinedStates[i];
      const device = userDefinedStates.find(device => device.id === userDefinedState.context.id);

      if (device == null) {
        await this.removeState(userDefinedState.UUID);
      } else {
        this.updateUserDefinedState(device);
      }
    }

    for (const userDefinedState of userDefinedStates) {
      const controller = this.switches.find(stateSwitch => stateSwitch.platformAccessory.context.id === userDefinedState.id);

      if (controller == null) {
        await this.createUserDefinedStateSwitch(userDefinedState);
      }
    }
  }

  /**
   * Updates the cached context, name and switch value of an existing user defined state.
   */
  private updateUserDefinedState(userDefinedState: BoschUserDefinedState | BoschUserDefinedStateLongPollingResult): void {
    const accessory = this.userDefinedStates.find(accessory => accessory.context.id === userDefinedState.id);

    if (accessory != null) {
      const context = {...accessory.context, ...userDefinedState};
      delete (context as Partial<BoschUserDefinedStateLongPollingResult>).deleted;

      if (JSON.stringify(context) !== JSON.stringify(accessory.context)) {
        accessory.context = context;
        this.updateDisplayName(accessory, this.getSwitchDisplayName(context.name));
        this.api.updatePlatformAccessories([accessory]);
      }
    }

    const stateSwitch = this.switches.find(stateSwitch => stateSwitch.platformAccessory.context.id === userDefinedState.id);
    stateSwitch?.onBoschEvent(userDefinedState);
  }

  private async syncAll(): Promise<void> {
    if (!this.config.disableClimateControls) {
      await this.syncAccessories();
    }

    if (this.config.enableUserDefinedStates) {
      await this.syncStates();
    }
  }

  private startPeriodicAccessorySync(): void {
    if (this.shuttingDown) {
      return;
    }

    const minutes = this.config.accessorySyncFrequency ??
      this.config.accessoryUpdateFrequency ??
      this.config.accessoryUpdates ??
      this.config.periodicUpdates;

    if (minutes == null || minutes < 1) {
      this.log.info('Periodic accessory updates are disabled');
      return;
    }

    this.timeoutId = setTimeout(async () => {
      this.log.debug('Running periodic accessory updates...');

      try {
        await this.syncAll();
      } catch (e) {
        this.log.warn(`Could not update accessories, retrying during next cycle in ${minutes} minutes: ${errorMessage(e)}`);
      }

      this.startPeriodicAccessorySync();
    }, minutes * 60 * 1000);
  }

  private stopPeriodicAccessorySync(): void {
    if (this.timeoutId == null) {
      return;
    }

    this.log.info('Stopping periodic accessory updates...');
    clearTimeout(this.timeoutId);
    this.timeoutId = undefined;
  }

  /**
   * Subscribes to long polling and starts polling. Retries with backoff on its own if anything fails.
   * Never rejects.
   */
  private async startLongPolling(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    this.log.info('Attempting to start long polling...');

    if (this.longPollingId != null) {
      this.log.info(`Long polling has already been started with ID ${this.longPollingId}`);
      return;
    }

    let longPollingId: string | null | undefined;

    try {
      longPollingId = await this.bshcApi.subscribe();
    } catch (e) {
      this.log.warn(`Could not start long polling: ${errorMessage(e)}`);
      this.scheduleLongPollingRestart();
      return;
    }

    if (longPollingId == null) {
      this.log.warn('Could not start long polling, no ID returned from API');
      this.scheduleLongPollingRestart();
      return;
    }

    if (this.shuttingDown) {
      this.bshcApi.unsubscribe(longPollingId).catch(() => undefined);
      return;
    }

    this.longPollingId = longPollingId;
    void this.poll(longPollingId);

    if (this.longPollingStartedBefore) {
      // the BSHC only queues events while a subscription exists, so changes may have been missed in between
      this.log.info('Long polling restarted, syncing accessories to catch up on missed events...');
      this.syncAll().catch(e => this.log.warn(`Could not sync accessories: ${errorMessage(e)}`));
    }

    this.longPollingStartedBefore = true;
  }

  private scheduleLongPollingRestart(): void {
    if (this.shuttingDown || this.longPollingRetryTimeoutId != null) {
      return;
    }

    const delayMs = this.longPollingRetryDelayMs;
    this.longPollingRetryDelayMs = Math.min(delayMs * 2, LONG_POLLING_MAX_RETRY_DELAY_MS);

    this.log.info(`Restarting long polling in ${Math.round(delayMs / 1000)} seconds...`);

    this.longPollingRetryTimeoutId = setTimeout(() => {
      this.longPollingRetryTimeoutId = null;
      void this.startLongPolling();
    }, delayMs);
  }

  /**
   * Never rejects.
   */
  private async stopLongPolling(): Promise<void> {
    this.log.info('Attempting to stop long polling...');

    if (this.longPollingId == null) {
      this.log.debug('No long polling to stop');
      return;
    }

    const longPollingId = this.longPollingId;
    this.longPollingId = null;

    try {
      await this.bshcApi.unsubscribe(longPollingId);
    } catch (e) {
      this.log.debug(`Could not unsubscribe long polling ID ${longPollingId}: ${errorMessage(e)}`);
    }
  }

  /**
   * Polls until polling fails, the subscription changes or the plugin shuts down. Never rejects.
   */
  private async poll(longPollingId: string): Promise<void> {
    while (!this.shuttingDown && this.longPollingId === longPollingId) {
      this.log.debug(`Opening long polling connection with ID ${longPollingId}...`);

      let result: BoschDeviceServiceData[];

      try {
        result = await this.bshcApi.poll(longPollingId);
      } catch (e) {
        if (this.shuttingDown || this.longPollingId !== longPollingId) {
          return;
        }

        this.log.error(`Long polling connection failed: ${errorMessage(e)}`);
        await this.stopLongPolling();
        this.scheduleLongPollingRestart();
        return;
      }

      this.longPollingRetryDelayMs = LONG_POLLING_MIN_RETRY_DELAY_MS;

      try {
        await this.handleLongPollingResult(result ?? []);
      } catch (e) {
        this.log.error(`Could not handle long polling result: ${errorMessage(e)}`);
      }
    }
  }

  private async handleLongPollingResult(longPollingResults: any[]): Promise<void> {
    this.log.debug('Handeling long polling result...');
    this.log.debug(pretty(longPollingResults));

    for (const longPollingResult of longPollingResults) {

      if (isBoschDeviceServiceData(longPollingResult)) {
        if (this.config.disableClimateControls) {
          continue;
        }

        const controller = this.controllers.find(controller => {
          return controller.platformAccessory.context.device.id === longPollingResult.deviceId;
        });

        if (controller != null) {
          controller.onBoschEvent(longPollingResult);
        }

      } else if (isUserDefinedStateLongPollingResult(longPollingResult)) {
        // the subscription includes all events, also when user defined states are disabled
        if (!this.config.enableUserDefinedStates) {
          continue;
        }

        if (longPollingResult.deleted) {
          this.log.debug(`Removing deleted user defined state switch ${longPollingResult.name || longPollingResult.id}.`);

          const userDefinedState = this.userDefinedStates.find(userDefinedState => {
            return userDefinedState.context.id === longPollingResult.id;
          });

          if (userDefinedState != null) {
            await this.removeState(userDefinedState.UUID);
          } else {
            this.log.debug(`Already removed switch for state ${longPollingResult.id}`);
          }

        } else {
          // create new switch, or update state of existing one

          const stateSwitch = this.switches.find(stateSwitch => {
            return stateSwitch.platformAccessory.context.id === longPollingResult.id;
          });

          if (stateSwitch == null) {
            // create new switch
            await this.createUserDefinedStateSwitch(longPollingResult as BoschUserDefinedState);
          } else {
            // also handles renamed states
            this.updateUserDefinedState(longPollingResult);
          }
        }
      }
    }
  }

  private isConfigured(key: keyof ConfigSchema): boolean {
    // an emptied field in the Homebridge UI may be stored as empty string
    return this.config[key] != null && this.config[key] !== '';
  }

  private async clearAccessories() {
    // we need to make sure that when climate controls were used before,
    // but got disabled now, we remove them from homekit
    if (this.accessories.length > 0) {
      this.log.info('Removing accessories as climate controls got disabled...');

      for (let i = this.accessories.length - 1; i >= 0; i--) {
        const accessory = this.accessories[i];
        await this.removeAccessory(accessory.UUID);
      }
    }
  }

  private async clearStates() {
    if (this.userDefinedStates.length > 0) {
      this.log.info('Removing user-defined state switches as states got disabled...');

      for (let i = this.userDefinedStates.length - 1; i >= 0; i--) {
        const userDefinedState = this.userDefinedStates[i];
        await this.removeState(userDefinedState.UUID);
      }
    }
  }

}
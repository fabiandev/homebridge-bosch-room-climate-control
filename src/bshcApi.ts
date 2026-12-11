import {lastValueFrom, concatMap, switchMap, from, filter, map, toArray} from 'rxjs';
import {BoschSmartHomeBridge, BshbResponse} from 'bosch-smart-home-bridge';
import {
  BoschClimateControlState,
  BoschDevice,
  BoschDeviceServiceData,
  BoschOperationMode,
  BoschRoom,
  BoschRoomControlMode,
  BoschUserDefinedState,
  BoschServiceId,
} from './types';

export class BshcApi {

  private readonly bshb: BoschSmartHomeBridge;

  constructor(bshb: BoschSmartHomeBridge) {
    this.bshb = bshb;
  }

  getServicePath(deviceId: string, serviceId: BoschServiceId): string {
    return `devices/${deviceId}/services/${serviceId}`;
  }

  pair(clientName: string, clientId: string, systemPassword: string) {
    return lastValueFrom(
      this.bshb.pairIfNeeded(clientName, clientId, systemPassword),
    );
  }

  /**
   * Makes an authenticated call to verify that the BSHC is reachable and the client is paired.
   */
  checkConnection() {
    return lastValueFrom(
      this.bshb.getBshcClient().getRooms(),
    );
  }

  subscribe() {
    return lastValueFrom(this.bshb
      .getBshcClient()
      .subscribe()
      .pipe(map(response => {
        return response.parsedResponse.result;
      })),
    );
  }

  unsubscribe(longPollingId: string) {
    return lastValueFrom(
      this.bshb
        .getBshcClient()
        .unsubscribe(longPollingId),
    );
  }

  poll(longPollingId: string) {
    return lastValueFrom(this.bshb
      .getBshcClient()
      .longPolling(longPollingId)
      .pipe(map((response) => {
        return response.parsedResponse.result;
      })),
    );
  }

  getRoomClimateDevices() {
    return lastValueFrom(
      this.bshb
        .getBshcClient()
        .getDevices()
        .pipe(
          concatMap((response: BshbResponse<BoschDevice[]>) => {
            const devices = response.parsedResponse;
            return from(devices);
          }), filter(device => {
            const deviceServiceIds = Object.values(device.deviceServiceIds);

            return deviceServiceIds?.includes(BoschServiceId.RoomClimateControl)
              && deviceServiceIds?.includes(BoschServiceId.TemperatureLevel);
          }),
          toArray(),
        ),
    );
  }

  getUserDefinedStates() {
    return lastValueFrom(this.bshb
      .getBshcClient()
      .getUserDefinedStates()
      .pipe(
        concatMap((response: BshbResponse<BoschUserDefinedState[]>) => {
          const devices = response.parsedResponse;
          return from(devices);
        }),
        toArray(),
      ));
  }

  getUserDefinedState(deviceId: string) {
    return lastValueFrom(
      this.bshb
        .getBshcClient()
        .getUserDefinedStates(deviceId)
        // had to cast it, as the client (in the current version) claims to return a list,
        // but in fact it is a single item (which makes sense when querying for a device id)
        .pipe(map((response: BshbResponse<any>) => response.parsedResponse as BoschUserDefinedState)));
  }

  async setUserDefinedState(deviceId: string, targetState: boolean) {
    return lastValueFrom(
      this.bshb.getBshcClient()
        .setUserDefinedState(deviceId, targetState));
  }

  getServiceData(deviceId: string) {
    return lastValueFrom(
      this.bshb.getBshcClient().getDeviceServices(deviceId, 'all')
        .pipe(
          switchMap((response: BshbResponse<BoschDeviceServiceData[]>) => {
            return from(response.parsedResponse);
          }),
          toArray(),
        ),
    );
  }

  getRoom(roomId: string) {
    return lastValueFrom(
      this.bshb.getBshcClient().getRoom(roomId)
        .pipe(
          map((response: BshbResponse<BoschRoom>) => {
            return response.parsedResponse;
          }),
        ),
    );
  }

  setTargetTemperature(deviceId: string, temperature: number) {
    const serviceId = BoschServiceId.RoomClimateControl;
    const deviceServicePath = this.getServicePath(deviceId, serviceId);

    const climateControlState: Partial<BoschClimateControlState> = {
      '@type': 'climateControlState',
      setpointTemperature: temperature,
    };

    return lastValueFrom(
      this.bshb
        .getBshcClient()
        .putState(
          deviceServicePath,
          climateControlState,
        ),
    );
  }

  setHeatingOff(deviceId: string) {
    const serviceId = BoschServiceId.RoomClimateControl;
    const deviceServicePath = this.getServicePath(deviceId, serviceId);

    const roomControlModeState = {
      '@type': 'climateControlState',
      roomControlMode: BoschRoomControlMode.OFF,
    };

    return lastValueFrom(
      this.bshb
        .getBshcClient()
        .putState(
          deviceServicePath,
          roomControlModeState,
        ),
    );
  }

  setHeatingAuto(deviceId: string) {
    return this.setHeating(deviceId, BoschOperationMode.AUTOMATIC);
  }

  setHeatingManual(deviceId: string) {
    return this.setHeating(deviceId, BoschOperationMode.MANUAL);
  }

  private setHeating(deviceId: string, operationMode: BoschOperationMode) {
    const deviceServicePath = this.getServicePath(deviceId, BoschServiceId.RoomClimateControl);

    // a single request, the BSHC accepts both properties at once (verified against a real controller)
    const state = {
      '@type': 'climateControlState',
      roomControlMode: BoschRoomControlMode.HEATING,
      operationMode,
    };

    return lastValueFrom(
      this.bshb
        .getBshcClient()
        .putState(
          deviceServicePath,
          state,
        ),
    );
  }
}
import {BoschServiceId} from './BoschServiceId';

export type BoschUserDefinedStateLongPollingResult = {
  '@type': BoschServiceId.UserDefinedState;
  id: string;
  // not set when deleted
  name?: string;
  state?: boolean;
  // sent by the BSHC with every user defined state event (verified against a real controller)
  deleted?: boolean;
};

export function isUserDefinedStateLongPollingResult(longPollingResult: any)
  : longPollingResult is BoschUserDefinedStateLongPollingResult {
  return longPollingResult?.['@type'] === BoschServiceId.UserDefinedState
    && typeof longPollingResult.id === 'string';
}
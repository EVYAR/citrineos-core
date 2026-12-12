// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import { OidcTokenProvider } from '@/apis/index.js';
import { type IAuthorizer, type IMessageContext } from '@citrineos/base';
import type { IAuthorizationRepository, IChargingStationRepository } from '@citrineos/dal';
import {
  type AuthorizationDto,
  AuthorizationStatusEnum,
  type AuthorizationStatusEnumType,
  AuthorizationWhitelistEnum,
  type ConnectorDto,
  type EvseDto,
  OCPPVersion,
  type RealTimeAuthorizationRequestBody,
  type RealTimeAuthorizationResponse,
  type SystemConfig,
} from '@citrineos/types';
import { ChargingCalloutDeclineNotifier } from './ChargingCalloutDeclineNotifier.js';
import { type ChargingCalloutStore, newCoreEvidenceRef } from './ChargingCalloutLedger.js';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';

/** A timed-out waiter must not cancel a shared OIDC request used by another caller. */
function beforeAuthorizationAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

type RealTimeRejectionReason =
  | 'STORED_STATUS_REJECTED'
  | 'STATION_LOOKUP_FAILED'
  | 'UNSUPPORTED_STATION_PROTOCOL'
  | 'INVALID_PROTOCOL_TARGET'
  | 'EXPLICIT_TARGET_NOT_FENCEABLE'
  | 'REPLAYED_LAST_ATTEMPT'
  | 'CALLOUT_BEGIN_FAILED'
  | 'CALLOUT_ALREADY_DECLINED'
  | 'OIDC_TOKEN_UNAVAILABLE'
  | 'REQUEST_DEADLINE_EXCEEDED'
  | 'RELAY_REQUEST_FAILED'
  | 'RELAY_HTTP_ERROR'
  | 'RELAY_RESPONSE_UNREADABLE'
  | 'RELAY_DECISION_UNRECOGNIZED'
  | 'RELAY_DENIED'
  | 'CALLOUT_NOT_PENDING'
  | 'CALLOUT_AUTHORIZATION_WRITE_FAILED';

type RelayDecision = 'BLOCKED' | 'EXPIRED' | 'NO_CREDIT' | 'NOT_ALLOWED';

export type RealTimeRejection = {
  reason: RealTimeRejectionReason;
  relayDecision?: RelayDecision;
  relayReasonCode?: string;
  relayDetailCode?: string;
  relayCorrelationId?: string;
  relayHttpStatus?: number;
};

const relayReasonCodes: Record<string, true> = {
  STATION_MAPPING_UNRESOLVED: true,
  LOCATION_TIER_UNRESOLVED: true,
  MASTER_CARD_RESOLVER_UNAVAILABLE: true,
  MASTER_CARD_BLOCKED: true,
  MASTER_CARD_DENIED: true,
  PACKAGE_ENFORCEMENT_EMSP_UNAVAILABLE: true,
  PACKAGE_CREDENTIAL_INVALID: true,
  CORE_TARGET_EVIDENCE_UNSUPPORTED: true,
  PACKAGE_TARGET_UNRESOLVED: true,
  PACKAGE_ADMISSION_UNAVAILABLE: true,
  PACKAGE_ADMISSION_NOT_READY: true,
  PACKAGE_ADMISSION_OUTCOME_UNKNOWN: true,
};
const relayDetailCodes: Record<string, true> = {
  ACCOUNT_SESSION_EXISTS: true,
  MEMBERSHIP_EXPIRED: true,
  MEMBERSHIP_REVOKED: true,
  PAYMENT_BLOCKED: true,
  PACKAGE_EXHAUSTED: true,
  ADMISSION_TIMEOUT: true,
  ADMISSION_UNAVAILABLE: true,
  ADMISSION_DENIAL_RESPONSE_INVALID: true,
  ADMISSION_NO_SEGMENT: true,
  ADMISSION_DISPATCH_AUTHORIZATION_MISSING: true,
  ADMISSION_DISPATCH_AUTHORIZATION_MISMATCH: true,
  ADMISSION_DISPATCH_AUTHORIZATION_EXPIRED: true,
  ADMISSION_SEGMENT_EXPIRED: true,
  ADMISSION_ENVELOPE_MISSING: true,
  ADMISSION_ENVELOPE_NOT_POSITIVE: true,
  ADMISSION_ENVELOPE_EXPIRED: true,
  ADMISSION_FINANCIAL_SECURITY_MISSING: true,
  ADMISSION_FINANCIAL_SECURITY_MISMATCH: true,
  ADMISSION_FINANCIAL_SECURITY_UNKNOWN: true,
  ADMISSION_FINANCIAL_SECURITY_EXPIRED: true,
  ADMISSION_FINANCIAL_REFS_MISSING: true,
  CREDENTIAL_CHECK_TIMEOUT: true,
  CREDENTIAL_CHECK_FAILED: true,
};

function isRelayDetailCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (Object.hasOwn(relayDetailCodes, value) ||
      (value.length === 18 && /^ADMISSION_HTTP_[45]\d\d$/.test(value)) ||
      (value.length === 25 && /^CREDENTIAL_CHECK_HTTP_[45]\d\d$/.test(value)))
  );
}

function relayRejection(
  relayDecision: RelayDecision,
  data: RealTimeAuthorizationResponse['data'],
): RealTimeRejection {
  const { reasonCode, detailCode, correlationId } = data;
  const rejection: RealTimeRejection = { reason: 'RELAY_DENIED', relayDecision };
  if (
    typeof reasonCode === 'string' &&
    (Object.hasOwn(relayReasonCodes, reasonCode) ||
      (reasonCode.startsWith('PACKAGE_ADMISSION_') &&
        isRelayDetailCode(reasonCode.slice('PACKAGE_ADMISSION_'.length))))
  ) {
    rejection.relayReasonCode = reasonCode;
  }
  if (isRelayDetailCode(detailCode)) rejection.relayDetailCode = detailCode;
  if (
    typeof correlationId === 'string' &&
    correlationId.length === 36 &&
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(correlationId)
  ) {
    rejection.relayCorrelationId = correlationId;
  }
  return rejection;
}

export class RealTimeAuthorizer implements IAuthorizer {
  private _chargingStationRepository: IChargingStationRepository;
  private _authorizationRepository: IAuthorizationRepository;
  private _config: SystemConfig;
  private readonly _logger: Logger<ILogObj>;
  private readonly _oidcTokenProvider?: OidcTokenProvider;
  private readonly _calloutStore?: ChargingCalloutStore;
  private readonly _declineNotifier?: ChargingCalloutDeclineNotifier;

  constructor(dependencies: {
    chargingStationRepository: IChargingStationRepository;
    authorizationRepository: IAuthorizationRepository;
    config: SystemConfig;
    logger: Logger<ILogObj>;
    chargingCalloutStore?: ChargingCalloutStore;
    declineNotifier?: ChargingCalloutDeclineNotifier;
  }) {
    const { chargingStationRepository, authorizationRepository, config, logger } = dependencies;
    const optional = <T>(read: () => T | undefined): T | undefined => {
      try {
        return read();
      } catch {
        return undefined;
      }
    };
    const callouts = config.realTimeAuthChargingCallouts;
    const chargingCalloutStore = callouts?.enabled ? dependencies.chargingCalloutStore : undefined;
    if (callouts?.enabled && !chargingCalloutStore) {
      throw new Error('Enabled charging callouts require a durable chargingCalloutStore');
    }
    const declineNotifier = optional(() => dependencies.declineNotifier);
    this._chargingStationRepository = chargingStationRepository;
    this._authorizationRepository = authorizationRepository;
    this._config = config;
    this._logger = logger.getSubLogger({ name: this.constructor.name });
    if (config.oidcClient) {
      this._oidcTokenProvider = new OidcTokenProvider(config.oidcClient, this._logger);
    }
    if (callouts?.enabled && chargingCalloutStore) {
      this._calloutStore = chargingCalloutStore;
      this._declineNotifier =
        declineNotifier ??
        new ChargingCalloutDeclineNotifier(chargingCalloutStore, callouts, this._logger);
      this._declineNotifier.start();
    }
  }

  async shutdown(): Promise<void> {
    await this._declineNotifier?.shutdown();
  }

  async authorize(
    authorization: AuthorizationDto,
    context: IMessageContext,
    evse?: EvseDto,
    connector?: ConnectorDto,
    onRejected?: (rejection: RealTimeRejection) => void,
  ): Promise<AuthorizationStatusEnumType> {
    delete context.chargingAdmissionProvenance;
    if (!authorization.realTimeAuthUrl) {
      this._logger.debug('No real-time authorization endpoint configured');
      return authorization.status;
    } else if (
      !authorization.realTimeAuth ||
      authorization.realTimeAuth === AuthorizationWhitelistEnum.Allowed
    ) {
      this._logger.debug('Real-time authorization skipped by whitelist policy');
      return authorization.status;
    } else if (authorization.status !== AuthorizationStatusEnum.Accepted) {
      onRejected?.({ reason: 'STORED_STATUS_REJECTED' });
      return authorization.status;
    }

    let evseId = undefined;
    let connectorId = undefined;
    let targetSource: RealTimeAuthorizationRequestBody['targetSource'] = 'NONE';
    let ocppEvseId: number | undefined = undefined;
    let explicitConnector: ConnectorDto | undefined;
    let ocppConnectorId: number | undefined = undefined;
    let result: AuthorizationStatusEnumType = AuthorizationStatusEnum.Invalid;
    let chargingCalloutRef: string | undefined;
    let oidcFailed = false;
    let reason: RealTimeRejectionReason = 'STATION_LOOKUP_FAILED';
    let deadline: AbortSignal | undefined;
    let expiresAt: number | undefined;
    let relayHttpStatus: number | undefined;
    let requiresLiveTarget = Boolean(
      this._calloutStore && (evse || connector || context.requiresExplicitAuthorizationTarget),
    );
    try {
      const chargingStation =
        await this._chargingStationRepository.readChargingStationByOcppConnectionName(
          context.tenantId,
          context.ocppConnectionName,
        );

      // Determine evseId and connectorId
      // Priority: provided evse and connector > provided evse with single connector > station with single evse and single connector
      if (evse && connector) {
        evseId = evse.id!;
        connectorId = connector.id!;
        explicitConnector = connector;
        targetSource = 'EXPLICIT';
      } else if (evse && !connector && evse.connectors?.length === 1) {
        evseId = evse.id!;
        connectorId = evse.connectors[0].id!;
        explicitConnector = evse.connectors[0];
        targetSource = 'EXPLICIT';
      } else if (
        chargingStation &&
        chargingStation.evses &&
        chargingStation.evses.length === 1 &&
        chargingStation.evses[0].connectors?.length === 1
      ) {
        evseId = chargingStation.evses[0].id!;
        connectorId = chargingStation.evses[0].connectors![0].id!;
        targetSource = 'INFERRED_SINGLE_CONNECTOR';
      }
      if (explicitConnector) {
        // OCPP 1.6 addresses connectors station-wide; 2.x addresses them within an EVSE.
        // Neither database IDs nor the other protocol's identifiers are wire fallbacks.
        switch (chargingStation?.protocol) {
          case OCPPVersion.OCPP1_6:
            ocppEvseId = explicitConnector.connectorId;
            ocppConnectorId = explicitConnector.connectorId;
            break;
          case OCPPVersion.OCPP2_0_1:
          case OCPPVersion.OCPP2_1:
            ocppEvseId = evse?.evseTypeId;
            ocppConnectorId = explicitConnector.evseTypeConnectorId;
            break;
          default:
            reason = 'UNSUPPORTED_STATION_PROTOCOL';
            throw new Error('Explicit charging target has no supported station protocol');
        }
        if (
          !Number.isInteger(ocppEvseId) ||
          ocppEvseId! <= 0 ||
          !Number.isInteger(ocppConnectorId) ||
          ocppConnectorId! <= 0
        ) {
          reason = 'INVALID_PROTOCOL_TARGET';
          throw new Error('Explicit charging target has no valid protocol identifiers');
        }
      }

      // A connector start must claim/check its durable fence and current package authority.
      // A recent Authorize answer cannot stand in for this explicit physical-start decision.
      requiresLiveTarget ||= Boolean(
        this._calloutStore &&
          targetSource === 'EXPLICIT' &&
          connectorId !== undefined &&
          authorization.id !== undefined,
      );
      if (
        requiresLiveTarget &&
        (targetSource !== 'EXPLICIT' || connectorId === undefined || authorization.id === undefined)
      ) {
        reason = 'EXPLICIT_TARGET_NOT_FENCEABLE';
        throw new Error('Explicit charging target cannot be durably fenced');
      }
      if (authorization.realTimeAuthLastAttempt && !requiresLiveTarget) {
        const realTimeAuthLastAttempt = authorization.realTimeAuthLastAttempt;
        // Check if last attempt was at the same station and connector within the timeout period
        if (
          (this._config.realTimeAuthReplayLastAttempt ?? true) &&
          context.ocppConnectionName === realTimeAuthLastAttempt.ocppConnectionName &&
          connectorId === realTimeAuthLastAttempt.connectorId
        ) {
          const lastAttempt = new Date(realTimeAuthLastAttempt.timestamp);
          const timeout =
            authorization.realTimeAuthTimeout ??
            this._config.timeouts.realTimeAuthDefaultTimeoutSeconds;
          const now = new Date();
          const diffInSeconds = (now.getTime() - lastAttempt.getTime()) / 1000;
          if (diffInSeconds < timeout) {
            if (realTimeAuthLastAttempt.result !== AuthorizationStatusEnum.Accepted) {
              onRejected?.({ reason: 'REPLAYED_LAST_ATTEMPT' });
            }
            return realTimeAuthLastAttempt.result;
          }
        }
      }

      // CGP-0012: target-specific callouts are pinned to a durable Core ref. A request Core already declined before power
      // stays fenced: it is answered declined without a new callout, so a late response can never authorize it.
      if (
        this._calloutStore &&
        targetSource === 'EXPLICIT' &&
        connectorId !== undefined &&
        authorization.id !== undefined
      ) {
        const callouts = this._config.realTimeAuthChargingCallouts!;
        reason = 'CALLOUT_BEGIN_FAILED';
        const begun = await this._calloutStore.begin(
          {
            tenantId: context.tenantId,
            ocppConnectionName: context.ocppConnectionName,
            authorizationId: authorization.id,
            connectorId,
          },
          new Date(),
          (this._config.realTimeAuthRequestTimeoutMs ?? 8000) * 2,
          callouts.fenceSeconds * 1000,
        );
        if (begun.kind === 'FENCED_DECLINED') {
          onRejected?.({ reason: 'CALLOUT_ALREADY_DECLINED' });
          return AuthorizationStatusEnum.Invalid;
        }
        chargingCalloutRef = begun.ref;
      }

      const payload: RealTimeAuthorizationRequestBody = {
        tenantPartnerId: authorization.tenantPartnerId,
        idToken: authorization.idToken,
        idTokenType: authorization.idTokenType!,
        locationId: chargingStation?.locationId?.toString(),
        ocppConnectionName: context.ocppConnectionName,
        ...(evseId !== undefined ? { evseId } : {}),
        ...(connectorId !== undefined ? { connectorId } : {}),
        targetSource,
        ...(ocppEvseId !== undefined ? { ocppEvseId } : {}),
        ...(ocppConnectorId !== undefined ? { ocppConnectorId } : {}),
        ...(chargingCalloutRef ? { chargingCalloutRef } : {}),
      };

      const headers: { [key: string]: string } = {
        'Content-Type': 'application/json',
      };

      const requestTimeoutMs = this._config.realTimeAuthRequestTimeoutMs ?? 8000;
      expiresAt = Date.now() + requestTimeoutMs;
      deadline = AbortSignal.timeout(requestTimeoutMs);
      if (this._oidcTokenProvider) {
        reason = 'OIDC_TOKEN_UNAVAILABLE';
        try {
          const token = await beforeAuthorizationAbort(
            this._oidcTokenProvider.getToken(),
            deadline,
          );
          headers['Authorization'] = `Bearer ${token}`;
        } catch (error) {
          oidcFailed = true;
          throw error;
        }
      }
      reason = 'REQUEST_DEADLINE_EXCEEDED';
      deadline.throwIfAborted();
      const remaining = Math.floor(expiresAt - Date.now()) - 50;
      if (remaining <= 0) throw new Error('Real-Time Auth deadline exceeded');
      headers['x-evyar-request-budget-ms'] = String(remaining);
      reason = 'RELAY_REQUEST_FAILED';
      const response = await beforeAuthorizationAbort(
        fetch(authorization.realTimeAuthUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: deadline,
        }),
        deadline,
      );

      if ('ok' in response && !response.ok) {
        reason = 'RELAY_HTTP_ERROR';
        if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599) {
          relayHttpStatus = response.status;
        }
        throw new Error('Realtime Auth endpoint rejected the request');
      }

      reason = 'RELAY_RESPONSE_UNREADABLE';
      const responseJson = await beforeAuthorizationAbort(response.json(), deadline);
      deadline.throwIfAborted();
      reason = 'REQUEST_DEADLINE_EXCEEDED';
      if (Date.now() >= expiresAt) throw new Error('Real-Time Auth deadline exceeded');

      const realTimeAuth: RealTimeAuthorizationResponse =
        responseJson as RealTimeAuthorizationResponse;
      const allowed = realTimeAuth?.data?.allowed;
      let relayDecision: RelayDecision | undefined;
      if (allowed) {
        switch (allowed) {
          case 'ALLOWED':
            result = AuthorizationStatusEnum.Accepted;
            break;
          case 'BLOCKED':
            relayDecision = allowed;
            result = AuthorizationStatusEnum.Blocked;
            break;
          case 'EXPIRED':
            relayDecision = allowed;
            result = AuthorizationStatusEnum.Expired;
            break;
          case 'NO_CREDIT':
            relayDecision = allowed;
            result = AuthorizationStatusEnum.NoCredit;
            break;
          case 'NOT_ALLOWED':
            relayDecision = allowed;
            result = AuthorizationStatusEnum.NotAtThisLocation;
            break;
          default:
            result = AuthorizationStatusEnum.Unknown;
        }
      } else {
        result = AuthorizationStatusEnum.Unknown;
      }
      if (onRejected && result !== AuthorizationStatusEnum.Accepted) {
        onRejected(
          relayDecision
            ? relayRejection(relayDecision, realTimeAuth.data)
            : { reason: 'RELAY_DECISION_UNRECOGNIZED' },
        );
      }
    } catch {
      if (deadline?.aborted || (expiresAt !== undefined && Date.now() >= expiresAt)) {
        reason = 'REQUEST_DEADLINE_EXCEEDED';
      }
      this._logger.error('Real-time authorization could not complete', {
        reason,
        relayHttpStatus,
      });
      if (
        authorization.realTimeAuth === AuthorizationWhitelistEnum.AllowedOffline &&
        !requiresLiveTarget &&
        !oidcFailed
      ) {
        result = AuthorizationStatusEnum.Accepted;
      }
      if (result !== AuthorizationStatusEnum.Accepted) onRejected?.({ reason, relayHttpStatus });
    }

    if (this._calloutStore && chargingCalloutRef) {
      result = await this.commitCalloutDecision(chargingCalloutRef, result, onRejected);
      if (result === AuthorizationStatusEnum.Accepted && context.nativeAdmissionRequest) {
        context.chargingAdmissionProvenance = {
          schemaVersion: '1.0.0',
          chargingCalloutRef,
          nativeRequestId: context.nativeAdmissionRequest.id,
          nativeRequestHash: context.nativeAdmissionRequest.hash,
        };
      }
    }

    authorization.realTimeAuthLastAttempt = {
      timestamp: new Date().toISOString(),
      result,
      ocppConnectionName: context.ocppConnectionName,
      evseId: evseId,
      ...(connectorId !== undefined ? { connectorId } : {}),
    };

    try {
      await this._authorizationRepository.updateByKey(
        context.tenantId,
        authorization,
        String(authorization.id!),
      );
    } catch {
      this._logger.error('Failed to save realTimeAuthLastAttempt');
    }

    return result;
  }

  /**
   * Durably commits the outcome of a pinned callout BEFORE Core answers the charger.
   * - Accepted: PENDING -> AUTHORIZED. If the request was already fenced as declined, a late acceptance must not power: Invalid.
   * - Anything else (declined, timeout, transport failure, malformed or unknown answer): PENDING -> DECLINED_BEFORE_POWER with a
   *   durable evidence ref, then the decline receipt is delivered to the adapter by the retrying notifier. If the ledger cannot
   *   be written, the answer is still declined (fail closed) and no receipt is emitted, so the adapter keeps the slot held.
   */
  private async commitCalloutDecision(
    ref: string,
    result: AuthorizationStatusEnumType,
    onRejected?: (rejection: RealTimeRejection) => void,
  ): Promise<AuthorizationStatusEnumType> {
    const store = this._calloutStore!;
    const now = new Date();
    if (result === AuthorizationStatusEnum.Accepted) {
      try {
        if (await store.markAuthorized(ref, now)) return result;
        onRejected?.({ reason: 'CALLOUT_NOT_PENDING' });
        this._logger.warn('Late real-time authorization was not applied: callout no longer pending');
      } catch {
        onRejected?.({ reason: 'CALLOUT_AUTHORIZATION_WRITE_FAILED' });
        this._logger.error('Could not persist real-time callout authorization');
      }
      return AuthorizationStatusEnum.Invalid;
    }
    try {
      if (await store.markDeclined(ref, newCoreEvidenceRef(), now)) {
        void this._declineNotifier
          ?.flush()
          .catch(() => this._logger.error('Could not flush real-time callout declines'));
      }
    } catch {
      this._logger.error('Could not durably decline real-time callout; no receipt will be emitted');
    }
    return result;
  }
}

export default RealTimeAuthorizer;

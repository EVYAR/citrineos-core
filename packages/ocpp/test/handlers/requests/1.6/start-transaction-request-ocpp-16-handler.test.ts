// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type IMessage, DEFAULT_TENANT_ID } from '@citrineos/base';
import {
  type AuthorizationDto,
  AuthorizationStatusEnum,
  AuthorizationWhitelistEnum,
  type OcppRequest,
  EventGroup,
  MessageOrigin,
  MessageState,
  OCPP1_6,
  OCPP_CallAction,
  OCPPVersion,
} from '@citrineos/types';
import type {
  IAuthorizationRepository,
  IConnectorRepository,
  IOCPPMessageRepository,
  ITransactionRepository,
} from '@citrineos/dal';
import { StartTransactionRequestOcpp16Handler } from '@handlers/index.js';
import { TransactionService } from '@modules/transactions/transaction-service.js';
import { InMemoryChargingCalloutStore } from '@services/authorizer/ChargingCalloutLedger.js';
import { RealTimeAuthorizer } from '@services/authorizer/real-time-authorizer.js';
import { aSystemConfig } from '@test/providers/system-config.js';
import {
  createTestContainer,
  makeMockOcppSender,
  type MockLogger,
  type MockOcppSender,
  mockDeps,
} from '@test/test-container.js';

function makeMessage<T extends OcppRequest>(payload: T): IMessage<T> {
  return {
    context: {
      tenantId: DEFAULT_TENANT_ID,
      ocppConnectionName: 'station-001',
      correlationId: 'corr-001',
      timestamp: new Date().toISOString(),
    },
    payload,
    origin: MessageOrigin.ChargingStation,
    eventGroup: EventGroup.Transactions,
    action: OCPP_CallAction.StartTransaction,
    state: MessageState.Request,
    protocol: OCPPVersion.OCPP1_6,
  };
}

function makeHandler(
  overrides: {
    connectorRepository?: Partial<IConnectorRepository>;
    transactionEventRepository?: Partial<ITransactionRepository>;
    ocppMessageRepository?: Partial<IOCPPMessageRepository>;
    transactionService?: Partial<TransactionService>;
  } = {},
) {
  const { logger } = createTestContainer();
  const ocppSender = makeMockOcppSender();

  const connectorRepository = {
    readConnectorByStationIdAndOcpp16ConnectorId: vi.fn().mockResolvedValue({
      id: 1,
      evse: { evseTypeId: 42 },
    }),
    ...overrides.connectorRepository,
  };

  const transactionEventRepository = {
    createTransactionByStartTransaction: vi.fn().mockResolvedValue({ transactionId: '100' }),
    ...overrides.transactionEventRepository,
  };

  const transactionService = {
    authorizeOcpp16IdToken: vi.fn().mockResolvedValue({
      response: {
        idTagInfo: { status: OCPP1_6.StartTransactionResponseStatus.Accepted },
        transactionId: 0,
      },
    }),
    deactivateReservation: vi.fn().mockResolvedValue(undefined),
    deactivateOtherActiveTransactionsAtEvse: vi.fn().mockResolvedValue(undefined),
    ...overrides.transactionService,
  };

  const handler = new StartTransactionRequestOcpp16Handler(
    mockDeps<typeof StartTransactionRequestOcpp16Handler>({
      logger,
      ocppSender,
      ocppMessageRepository: overrides.ocppMessageRepository,
      connectorRepository,
      transactionRepository: transactionEventRepository,
      transactionService,
    }),
  );

  return {
    handler,
    ocppSender,
    connectorRepository,
    transactionEventRepository,
    transactionService,
    logger,
  };
}

describe('StartTransactionRequestOcpp16Handler', () => {
  it('returns the committed transaction number on an exact retry without creating or deactivating a session', async () => {
    const reply = {
      transactionId: 1837,
      idTagInfo: { status: OCPP1_6.StartTransactionResponseStatus.Accepted },
    };
    const lookup = vi.fn().mockResolvedValue(reply);
    const { handler, ocppSender, transactionService, transactionEventRepository, logger } =
      makeHandler({
        ocppMessageRepository: { findAcceptedStartRetry: lookup },
        transactionService: {
          authorizeOcpp16IdToken: vi.fn().mockResolvedValue({
            response: {
              transactionId: 0,
              idTagInfo: { status: OCPP1_6.StartTransactionResponseStatus.ConcurrentTx },
            },
            rejection: { reason: 'CONCURRENT_TRANSACTION' },
          }),
        },
      });
    const message = makeMessage({
      connectorId: 1,
      idTag: 'retry',
      timestamp: new Date().toISOString(),
      meterStart: 100,
    });
    await handler.handle(message);
    expect(lookup).toHaveBeenCalledWith(DEFAULT_TENANT_ID, 'station-001', message.payload);
    expect(ocppSender.sendCallResultWithMessage).toHaveBeenCalledWith(message, reply);
    expect(transactionEventRepository.createTransactionByStartTransaction).not.toHaveBeenCalled();
    expect(transactionService.deactivateOtherActiveTransactionsAtEvse).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
  describe('deactivateOtherActiveTransactionsAtEvse16', () => {
    it('calls deactivateOtherActiveTransactionsAtEvse when connector is found', async () => {
      const { handler, transactionService } = makeHandler();

      const payload: OCPP1_6.StartTransactionRequest = {
        connectorId: 1,
        idTag: 'TAG001',
        meterStart: 0,
        timestamp: new Date().toISOString(),
      };

      await handler.handle(makeMessage(payload));

      expect(transactionService.deactivateOtherActiveTransactionsAtEvse).toHaveBeenCalledOnce();
      expect(transactionService.deactivateOtherActiveTransactionsAtEvse).toHaveBeenCalledWith(
        DEFAULT_TENANT_ID,
        expect.any(String),
        'station-001',
        1,
      );
    });

    it('does NOT call deactivateOtherActiveTransactionsAtEvse when authorization is rejected', async () => {
      const { handler, transactionService, transactionEventRepository } = makeHandler({
        transactionService: {
          authorizeOcpp16IdToken: vi.fn().mockResolvedValue({
            response: {
              idTagInfo: { status: OCPP1_6.StartTransactionResponseStatus.ConcurrentTx },
              transactionId: 0,
            },
            rejection: { reason: 'CONCURRENT_TRANSACTION' },
          }),
        },
      });

      const payload: OCPP1_6.StartTransactionRequest = {
        connectorId: 1,
        idTag: 'TAG001',
        meterStart: 0,
        timestamp: new Date().toISOString(),
      };

      await handler.handle(makeMessage(payload));

      expect(transactionEventRepository.createTransactionByStartTransaction).not.toHaveBeenCalled();
      expect(transactionService.deactivateOtherActiveTransactionsAtEvse).not.toHaveBeenCalled();
    });

    it('does NOT call deactivateOtherActiveTransactionsAtEvse when transaction creation errors', async () => {
      const { handler, transactionService, ocppSender, logger } = makeHandler({
        transactionEventRepository: {
          createTransactionByStartTransaction: vi
            .fn()
            .mockRejectedValue(new Error('private database connection and request details')),
        },
      });

      const payload: OCPP1_6.StartTransactionRequest = {
        connectorId: 1,
        idTag: 'TAG001',
        meterStart: 0,
        timestamp: new Date().toISOString(),
      };

      await handler.handle(makeMessage(payload));

      expect(transactionService.deactivateOtherActiveTransactionsAtEvse).not.toHaveBeenCalled();
      expectRejected(ocppSender, OCPP1_6.StartTransactionResponseStatus.Invalid);
      expect(logger.warn).toHaveBeenCalledWith(
        'OCPP 1.6 StartTransaction rejected',
        expect.objectContaining({ reason: 'TRANSACTION_CREATE_FAILED' }),
      );
      expect(logText(logger)).not.toContain('private database connection and request details');
    });

    it('throws and does NOT call deactivateOtherActiveTransactionsAtEvse when connector is not found', async () => {
      const { handler, connectorRepository, transactionService } = makeHandler();
      (
        connectorRepository.readConnectorByStationIdAndOcpp16ConnectorId as ReturnType<typeof vi.fn>
      ).mockResolvedValue(null);

      const payload: OCPP1_6.StartTransactionRequest = {
        connectorId: 99,
        idTag: 'TAG001',
        meterStart: 0,
        timestamp: new Date().toISOString(),
      };

      await expect(handler.handle(makeMessage(payload))).rejects.toThrow(
        'Unable to find connector 99',
      );

      expect(transactionService.deactivateOtherActiveTransactionsAtEvse).not.toHaveBeenCalled();
    });
  });
});

const REJECTION_MESSAGE = 'OCPP 1.6 StartTransaction rejected';
const RELAY_CORRELATION = '1c2cea03-226a-4326-9afe-9ee70a14fc6e';
const PRIVATE_TOKEN = 'private-tag-123';
const PRIVATE_STATION_NAME = 'untrusted-station@example.test';
const PRIVATE_CALL_ID = 'untrusted-correlation@example.test';
const PRIVATE_RESPONSE_TEXT = 'Private Alice alice@example.test';

function logText(logger: MockLogger): string {
  return JSON.stringify([
    ...logger.debug.mock.calls,
    ...logger.info.mock.calls,
    ...logger.warn.mock.calls,
    ...logger.error.mock.calls,
  ]);
}

function expectRejected(sender: MockOcppSender, status: OCPP1_6.StartTransactionResponseStatus) {
  expect(sender.sendCallResultWithMessage).toHaveBeenCalledWith(expect.anything(), {
    idTagInfo: { status },
    transactionId: 0,
  });
}

function makeActualStart(
  overrides: { authorizations?: AuthorizationDto[]; lookupError?: Error } = {},
) {
  const { logger } = createTestContainer();
  const authorization: AuthorizationDto = {
    id: 42,
    idToken: PRIVATE_TOKEN,
    idTokenType: 'ISO14443',
    status: AuthorizationStatusEnum.Accepted,
    tenantPartnerId: null,
    realTimeAuth: AuthorizationWhitelistEnum.AllowedOffline,
    realTimeAuthUrl: 'https://relay.example.test/private-endpoint',
  };
  const authorizations = overrides.authorizations ?? [authorization];
  const authorizationRepository = {
    readAllByQuerystring: overrides.lookupError
      ? vi.fn().mockRejectedValue(overrides.lookupError)
      : vi.fn().mockResolvedValue(authorizations),
    updateByKey: vi.fn().mockResolvedValue(undefined),
  } satisfies Partial<IAuthorizationRepository>;
  const connectorRepository = {
    readConnectorByStationIdAndOcpp16ConnectorId: vi.fn().mockResolvedValue({
      id: 100,
      connectorId: 2,
      evse: { id: 10, evseTypeId: 2 },
    }),
  };
  const transactionRepository = {
    createTransactionByStartTransaction: vi.fn(),
    readAllActiveTransactionsByAuthorizationId: vi.fn().mockResolvedValue([]),
  };
  const store = new InMemoryChargingCalloutStore();
  const authorizer = new RealTimeAuthorizer(
    mockDeps<typeof RealTimeAuthorizer>({
      logger,
      authorizationRepository,
      config: aSystemConfig({ realTimeAuthChargingCallouts: { enabled: true } }),
      chargingStationRepository: {
        readChargingStationByOcppConnectionName: vi
          .fn()
          .mockResolvedValue({ protocol: OCPPVersion.OCPP1_6 }),
      },
      chargingCalloutStore: store,
      declineNotifier: {
        start: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
      },
    }),
  );
  const transactionService = new TransactionService(
    mockDeps<typeof TransactionService>({
      logger,
      authorizationRepository,
      connectorRepository,
      transactionRepository,
      realTimeAuthorizer: authorizer,
    }),
  );
  const ocppSender = makeMockOcppSender();
  const handler = new StartTransactionRequestOcpp16Handler(
    mockDeps<typeof StartTransactionRequestOcpp16Handler>({
      logger,
      ocppSender,
      connectorRepository,
      transactionRepository,
      transactionService,
    }),
  );
  const message = makeMessage({
    connectorId: 2,
    idTag: PRIVATE_TOKEN,
    timestamp: new Date().toISOString(),
    meterStart: 1927235,
  });
  message.context.ocppConnectionName = PRIVATE_STATION_NAME;
  message.context.correlationId = PRIVATE_CALL_ID;
  return { handler, logger, message, ocppSender, transactionRepository, store };
}

describe('Actual OCPP 1.6 StartTransaction rejection diagnostics', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      input: {
        reasonCode: 'PACKAGE_ADMISSION_OUTCOME_UNKNOWN',
        detailCode: 'ADMISSION_HTTP_503',
        correlationId: RELAY_CORRELATION,
      },
      expected: {
        relayReasonCode: 'PACKAGE_ADMISSION_OUTCOME_UNKNOWN',
        relayDetailCode: 'ADMISSION_HTTP_503',
        relayCorrelationId: RELAY_CORRELATION,
      },
    },
    {
      input: {
        reasonCode: 'PACKAGE_ENFORCEMENT_EMSP_UNAVAILABLE',
        detailCode: 'CREDENTIAL_CHECK_TIMEOUT',
        correlationId: RELAY_CORRELATION,
      },
      expected: {
        relayReasonCode: 'PACKAGE_ENFORCEMENT_EMSP_UNAVAILABLE',
        relayDetailCode: 'CREDENTIAL_CHECK_TIMEOUT',
        relayCorrelationId: RELAY_CORRELATION,
      },
    },
    {
      input: {
        reasonCode: 'EXAMPLE_UNRECOGNIZED_REASON',
        detailCode: 'ADMISSION_HTTP_503\n',
        correlationId: PRIVATE_CALL_ID,
      },
      expected: {},
    },
    { input: { reasonCode: 'constructor' }, expected: {} },
    { input: {}, expected: {} },
  ])('logs safe BLOCKED details: $input.reasonCode', async ({ input, expected }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          data: { allowed: 'BLOCKED', reason: PRIVATE_RESPONSE_TEXT, ...input },
        }),
      ),
    );
    const { handler, logger, message, ocppSender, store, transactionRepository } = makeActualStart();

    await handler.handle(message);

    expectRejected(ocppSender, OCPP1_6.StartTransactionResponseStatus.Blocked);
    expect(transactionRepository.createTransactionByStartTransaction).not.toHaveBeenCalled();
    expect([...store.rows.values()][0]?.state).toBe('DECLINED_BEFORE_POWER');
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(REJECTION_MESSAGE, {
      event: 'ocpp.start_transaction.rejected',
      tenantId: DEFAULT_TENANT_ID,
      stationIdHash: createHash('sha256').update(PRIVATE_STATION_NAME).digest('hex'),
      correlationIdHash: createHash('sha256').update(PRIVATE_CALL_ID).digest('hex'),
      connectorId: 2,
      status: OCPP1_6.StartTransactionResponseStatus.Blocked,
      transactionId: 0,
      reason: 'TARGET_AUTHORIZATION_REJECTED',
      authorizer: 'REALTIME',
      realtime: { reason: 'RELAY_DENIED', relayDecision: 'BLOCKED', ...expected },
    });
    const logged = logText(logger);
    for (const privateValue of [
      PRIVATE_TOKEN,
      PRIVATE_STATION_NAME,
      PRIVATE_CALL_ID,
      PRIVATE_RESPONSE_TEXT,
      'private-endpoint',
      '1927235',
    ]) {
      expect(logged).not.toContain(privateValue);
    }
  });

  it('distinguishes an ambiguous relay decision from a real denial without trusting its metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          data: {
            allowed: PRIVATE_RESPONSE_TEXT,
            reasonCode: 'PACKAGE_ADMISSION_OUTCOME_UNKNOWN',
            correlationId: RELAY_CORRELATION,
          },
        }),
      ),
    );
    const { handler, logger, message, ocppSender, store, transactionRepository } = makeActualStart();

    await handler.handle(message);

    expectRejected(ocppSender, OCPP1_6.StartTransactionResponseStatus.Invalid);
    expect(transactionRepository.createTransactionByStartTransaction).not.toHaveBeenCalled();
    expect([...store.rows.values()][0]?.state).toBe('DECLINED_BEFORE_POWER');
    expect(logger.warn).toHaveBeenCalledWith(
      REJECTION_MESSAGE,
      expect.objectContaining({
        reason: 'TARGET_STATUS_UNSUPPORTED',
        authorizer: 'REALTIME',
        realtime: { reason: 'RELAY_DECISION_UNRECOGNIZED' },
      }),
    );
    expect(logText(logger)).not.toContain(PRIVATE_RESPONSE_TEXT);
    expect(logText(logger)).not.toContain(RELAY_CORRELATION);
  });

  it('keeps transport failures closed despite AllowedOffline and never logs the upstream error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(PRIVATE_RESPONSE_TEXT)));
    const { handler, logger, message, ocppSender, store } = makeActualStart();

    await handler.handle(message);

    expectRejected(ocppSender, OCPP1_6.StartTransactionResponseStatus.Invalid);
    expect([...store.rows.values()][0]?.state).toBe('DECLINED_BEFORE_POWER');
    expect(logger.warn).toHaveBeenCalledWith(
      REJECTION_MESSAGE,
      expect.objectContaining({
        reason: 'TARGET_AUTHORIZATION_REJECTED',
        authorizer: 'REALTIME',
        realtime: { reason: 'RELAY_REQUEST_FAILED' },
      }),
    );
    expect(logText(logger)).not.toContain(PRIVATE_RESPONSE_TEXT);
    expect(logText(logger)).not.toContain(PRIVATE_TOKEN);
  });

  it('does not trust an ambiguous token lookup or leak the matching authorization records', async () => {
    const blocked: AuthorizationDto = {
      id: 42,
      idToken: PRIVATE_TOKEN,
      idTokenType: 'ISO14443',
      status: AuthorizationStatusEnum.Blocked,
      tenantPartnerId: null,
    };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { handler, logger, message, ocppSender, transactionRepository } = makeActualStart({
      authorizations: [blocked, { ...blocked, status: AuthorizationStatusEnum.Accepted }],
    });

    await handler.handle(message);

    expectRejected(ocppSender, OCPP1_6.StartTransactionResponseStatus.Invalid);
    expect(transactionRepository.createTransactionByStartTransaction).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      REJECTION_MESSAGE,
      expect.objectContaining({ reason: 'AUTHORIZATION_AMBIGUOUS' }),
    );
    expect(logText(logger)).not.toContain(PRIVATE_TOKEN);
  });

  it.each([
    { overrides: { authorizations: [] }, reason: 'AUTHORIZATION_NOT_FOUND' },
    {
      overrides: { lookupError: new Error(PRIVATE_RESPONSE_TEXT) },
      reason: 'AUTHORIZATION_LOOKUP_FAILED',
    },
  ])('logs $reason without leaking repository errors', async ({ overrides, reason }) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { handler, logger, message, ocppSender } = makeActualStart(overrides);

    await handler.handle(message);

    expectRejected(ocppSender, OCPP1_6.StartTransactionResponseStatus.Invalid);
    expect(fetch).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      REJECTION_MESSAGE,
      expect.objectContaining({ reason }),
    );
    expect(logText(logger)).not.toContain(PRIVATE_RESPONSE_TEXT);
  });
});

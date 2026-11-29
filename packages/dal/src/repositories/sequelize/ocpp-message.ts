// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { type OCPPMessageDto, type OCPP1_6 } from '@citrineos/types';
import type { IOCPPMessageRepository } from '../repositories.js';
import { QueryTypes } from 'sequelize';
import { OCPPMessage } from '../../models/ocpp-message.js';
import { SequelizeRepository, type SequelizeRepositoryDependencies } from './base.js';
import { resolveStationIdOrThrow } from './resolve-station-id.js';

export class SequelizeOCPPMessageRepository
  extends SequelizeRepository<OCPPMessage>
  implements IOCPPMessageRepository
{
  constructor({ config, logger, sequelizeInstance }: SequelizeRepositoryDependencies) {
    super({ config, namespace: OCPPMessage.MODEL_NAME, logger, sequelizeInstance });
  }

  /**
   * This method does not handle associating request/response messages.
   * A database trigger handles that automatically on insert--make sure the trigger is installed in the database.
   *
   * @param tenantId
   * @param message
   * @returns
   */
  public async createOCPPMessage(
    tenantId: number,
    ocppConnectionName: string,
    message: Omit<OCPPMessageDto, 'stationId'>,
  ): Promise<OCPPMessage> {
    const stationId = await resolveStationIdOrThrow(
      tenantId,
      ocppConnectionName,
      'persist an OCPP message',
    );
    return this.create(tenantId, OCPPMessage.build({ ...message, stationId }));
  }

  /** Recover the existing reply only while the exact physical transaction is still open. */
  async findAcceptedStartRetry(
    tenantId: number,
    ocppConnectionName: string,
    request: OCPP1_6.StartTransactionRequest,
  ): Promise<OCPP1_6.StartTransactionResponse | undefined> {
    const rows = await this.s.query<{ reply: OCPP1_6.StartTransactionResponse }>(
      `SELECT DISTINCT ack.payload AS reply
       FROM "ChargingStations" station
       JOIN "OCPPMessages" original ON original."stationId" = station.id
         AND original."tenantId" = station."tenantId"
       JOIN "OCPPMessages" ack ON ack."requestMessageId" = original.id
         AND ack."stationId" = station.id AND ack."tenantId" = station."tenantId"
       JOIN "Transactions" tx ON tx."tenantId" = station."tenantId" AND tx."stationId" = station.id
         AND tx."transactionId" = ack.payload->>'transactionId'
         AND tx."startTime" = $4::timestamptz AND tx."isActive" AND tx."endTime" IS NULL
       WHERE station."tenantId" = $1 AND station."ocppConnectionName" = $2
         AND original.protocol = 'ocpp1.6' AND original.action = 'StartTransaction'
         AND original.type = 2 AND original.origin = 'cs' AND original.payload = $3::jsonb
         AND original.timestamp BETWEEN now() - interval '6 minutes' AND now()
         AND ack.type = 3 AND ack.origin = 'csms' AND ack.payload#>>'{idTagInfo,status}' = 'Accepted'
         AND NOT EXISTS (
           SELECT FROM "OCPPMessages" later WHERE later."tenantId" = station."tenantId"
             AND later."stationId" = station.id AND later.timestamp >= original.timestamp
             AND later.id > original.id AND later.type = 2 AND (
               (later.action IN ('StopTransaction','RemoteStopTransaction')
                 AND later.payload->>'transactionId' = tx."transactionId")
               OR (later.action = 'StartTransaction' AND later.payload->>'connectorId' = $5
                 AND later.payload <> original.payload)
             )
         ) LIMIT 2`,
      { type: QueryTypes.SELECT, bind: [tenantId, ocppConnectionName, JSON.stringify(request),
          request.timestamp, String(request.connectorId)] },
    );
    if (rows.length !== 1) return undefined;
    const reply = rows[0].reply;
    return Number.isSafeInteger(reply.transactionId) && reply.transactionId > 0 ? reply : undefined;
  }

  public async getRequestByCorrelationId(
    tenantId: number,
    correlationId: string,
  ): Promise<OCPPMessage | undefined> {
    return this.readOnlyOneByQuery(tenantId, {
      where: { tenantId, correlationId, requestMessageId: null },
    });
  }
}

export default SequelizeOCPPMessageRepository;

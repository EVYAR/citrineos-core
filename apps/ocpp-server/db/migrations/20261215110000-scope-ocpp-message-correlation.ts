// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { QueryInterface } from 'sequelize';

// Core timestamps the frames at receipt/send, before asynchronous persistence.
// A reused wire ID is not a permanent pairing key. Leave very late responses
// unpaired rather than attaching them to a different occurrence.
const CORRELATION_WINDOW = "interval '5 minutes'";

async function install(queryInterface: QueryInterface, bounded: boolean): Promise<void> {
  await queryInterface.sequelize.transaction(async (transaction) => {
    await queryInterface.sequelize.query(`
      CREATE OR REPLACE FUNCTION ocpp_correlate_response() RETURNS trigger AS $$
      DECLARE
        v_call_id integer;
        v_call_action varchar;
      BEGIN
        PERFORM ocpp_lock_correlation_key(NEW."tenantId", NEW."stationId", NEW."correlationId");
        SELECT c.id, c.action INTO v_call_id, v_call_action
          FROM "OCPPMessages" c
         WHERE c."tenantId" = NEW."tenantId"
           AND c."stationId" = NEW."stationId"
           AND c."correlationId" = NEW."correlationId"
           AND c.type = 2
           ${bounded ? `
           AND NEW.origin IN ('cs', 'csms')
           AND c.origin = CASE NEW.origin WHEN 'cs' THEN 'csms' ELSE 'cs' END
           AND c.protocol = NEW.protocol
           AND (NEW.action IS NULL OR c.action = NEW.action)
           AND c.timestamp BETWEEN NEW.timestamp - ${CORRELATION_WINDOW} AND NEW.timestamp` : ''}
           AND NOT EXISTS (SELECT 1 FROM "OCPPMessages" r WHERE r."requestMessageId" = c.id)
         ORDER BY ${bounded ? 'c.timestamp' : 'c."createdAt"'} DESC, c.id DESC
         LIMIT 1 FOR UPDATE OF c;

        IF FOUND THEN
          NEW."requestMessageId" := v_call_id;
          NEW.action := COALESCE(NEW.action, v_call_action);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      CREATE OR REPLACE FUNCTION ocpp_correlate_call() RETURNS trigger AS $$
      DECLARE
        v_response_id integer;
      BEGIN
        PERFORM ocpp_lock_correlation_key(NEW."tenantId", NEW."stationId", NEW."correlationId");
        SELECT r.id INTO v_response_id
          FROM "OCPPMessages" r
         WHERE r."tenantId" = NEW."tenantId"
           AND r."stationId" = NEW."stationId"
           AND r."correlationId" = NEW."correlationId"
           AND r.type IN (3, 4)
           AND r."requestMessageId" IS NULL
           AND r.id <> NEW.id
           ${bounded ? `
           AND NEW.origin IN ('cs', 'csms')
           AND r.origin = CASE NEW.origin WHEN 'cs' THEN 'csms' ELSE 'cs' END
           AND r.protocol = NEW.protocol
           AND (r.action IS NULL OR r.action = NEW.action)
           AND r.timestamp BETWEEN NEW.timestamp AND NEW.timestamp + ${CORRELATION_WINDOW}` : ''}
         ORDER BY ${bounded ? 'r.timestamp' : 'r."createdAt"'} ASC, r.id ASC
         LIMIT 1 FOR UPDATE OF r;

        IF FOUND THEN
          UPDATE "OCPPMessages"
             SET "requestMessageId" = NEW.id,
                 action = COALESCE(action, NEW.action)
           WHERE id = v_response_id;
        END IF;
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql;
    `, { transaction });
  });
}

export function up(queryInterface: QueryInterface): Promise<void> {
  return install(queryInterface, true);
}

export function down(queryInterface: QueryInterface): Promise<void> {
  return install(queryInterface, false);
}

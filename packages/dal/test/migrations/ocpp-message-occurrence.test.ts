// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryTypes, Sequelize } from 'sequelize';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const migrations = fileURLToPath(new URL('../../../../apps/ocpp-server/db/migrations/', import.meta.url));
let container: StartedTestContainer;
let db: Sequelize;
let station: number;
let time: Date;

beforeAll(async () => {
  container = await new GenericContainer('postgis/postgis:16-3.5-alpine')
    .withEnvironment({ POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'citrineos_test' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  db = new Sequelize('citrineos_test', 'test', 'test', {
    dialect: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), logging: false,
  });
  // The new disposable database has no application writers or deliveries.
  vi.stubEnv('EVYAR_STATUS_INGRESS_OFFLINE_CUTOVER', 'acknowledged');
  try {
    // Discover the same ordered migration set as the deployment runner.
    for (const file of readdirSync(migrations).filter((file) => file.endsWith('.ts')).sort()) {
      const migration = await import(`${migrations}${file}`);
      await (migration.default ?? migration).up(db.getQueryInterface(), Sequelize);
    }
  } finally {
    vi.unstubAllEnvs();
  }
  const [row] = await db.query<{ id: number; now: Date }>(`
    INSERT INTO "ChargingStations" ("ocppConnectionName", "isOnline", "tenantId", "createdAt", "updatedAt")
    VALUES ('ocpp-occurrence-test', true, 1, now(), now()) RETURNING id, now()`, { type: QueryTypes.SELECT });
  station = row!.id;
  time = row!.now;
});

afterAll(async () => {
  await db?.close();
  await container?.stop();
});

interface FrameRow { id: number; requestMessageId: number | null; action: string | null }
async function frame(wire: string, type: number, origin: string, action: string | null, seconds: number) {
  const [row] = await db.query<FrameRow>(`
    INSERT INTO "OCPPMessages" ("tenantId", "stationId", "correlationId", type, origin, protocol, action,
      "timestamp", "createdAt", "updatedAt", raw)
    VALUES (1,$1,$2,$3,$4,'ocpp1.6',$5,$6,$6,$6,'[]') RETURNING id, "requestMessageId", action`, {
    bind: [station, wire, type, origin, action, new Date(time.getTime() + seconds * 1000)],
    type: QueryTypes.SELECT,
  });
  return row!;
}

async function stored(id: number) {
  const [row] = await db.query<FrameRow>(`SELECT id, "requestMessageId", action FROM "OCPPMessages" WHERE id=$1`,
    { bind: [id], type: QueryTypes.SELECT });
  return row;
}

describe('Core OCPP message correlation', () => {
  it('does not cross-link an abandoned heartbeat and a later charging start that reuse a wire ID', async () => {
    const oldReply = await frame('reused', 3, 'csms', 'Heartbeat', -28 * 86400 + 1);
    // The old reply arrived before its CALL. No historic CALL was retained.
    const start = await frame('reused', 2, 'cs', 'StartTransaction', 0);
    const accepted = await frame('reused', 3, 'csms', 'StartTransaction', 1);
    expect(await stored(oldReply.id)).toMatchObject({ requestMessageId: null });
    expect(await stored(accepted.id)).toMatchObject({ requestMessageId: start.id, action: 'StartTransaction' });
  });

  it('lets the real start adopt its result when storage receives the result first', async () => {
    const stale = await frame('result-first', 2, 'cs', 'StartTransaction', -28 * 86400);
    const result = await frame('result-first', 3, 'csms', null, 2);
    expect(await stored(result.id)).toMatchObject({ requestMessageId: null });
    const start = await frame('result-first', 2, 'cs', 'StartTransaction', 1);
    expect(await stored(result.id)).toMatchObject({ requestMessageId: start.id, action: 'StartTransaction' });
    expect(start.id).not.toBe(stale.id);
  });

  it('does not let a stale unpaired result claim a new CALL with the same action', async () => {
    const stale = await frame('late-reuse', 3, 'csms', 'StartTransaction', -600);
    const start = await frame('late-reuse', 2, 'cs', 'StartTransaction', 0);
    const result = await frame('late-reuse', 3, 'csms', 'StartTransaction', 1);
    expect(await stored(stale.id)).toMatchObject({ requestMessageId: null });
    expect(await stored(result.id)).toMatchObject({ requestMessageId: start.id });
  });

  it('does not pair a response from the wrong direction or with a different known action', async () => {
    const correct = await frame('directions', 2, 'cs', 'StartTransaction', 0);
    await frame('directions', 2, 'csms', 'RemoteStartTransaction', 1);
    await frame('directions', 2, 'cs', 'Heartbeat', 2);
    const result = await frame('directions', 3, 'csms', 'StartTransaction', 3);
    expect(await stored(result.id)).toMatchObject({ requestMessageId: correct.id });
  });

  it('keeps ordinary command responses and CALLERRORs correlated in both arrival orders', async () => {
    const command = await frame('outgoing', 2, 'csms', 'RemoteStopTransaction', 0);
    const result = await frame('outgoing', 3, 'cs', null, 1);
    expect(await stored(result.id)).toMatchObject({ requestMessageId: command.id, action: 'RemoteStopTransaction' });
    const error = await frame('error', 4, 'csms', null, 3);
    const call = await frame('error', 2, 'cs', 'Authorize', 2);
    expect(await stored(error.id)).toMatchObject({ requestMessageId: call.id, action: 'Authorize' });
  });
});

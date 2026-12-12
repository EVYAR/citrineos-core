// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import type { ILogObj, Logger } from 'tslog';
import type { ChargingCalloutRow, ChargingCalloutStore } from './ChargingCalloutLedger.js';

export interface DeclineNotifierConfig {
  adapterBaseUrl?: string;
  webhookToken?: string;
  tenantMap: Record<string, string>;
  declineRetryBaseMs: number;
  declineRetryMaxMs: number;
  declineMaxAttempts: number;
  declineRequestTimeoutMs: number;
}

/**
 * Delivers durable DECLINED_BEFORE_POWER receipts to the adapter. Only rows Core ALREADY committed as declined are sent,
 * and only with the exact body the adapter validates: `{schemaVersion, tenantId, coreEvidenceRef}`. Anything that cannot
 * be delivered (no tenant mapping, adapter unreachable, adapter does not know the callout) is retried with backoff and
 * then abandoned - which leaves the adapter holding the slot. A receipt is never invented from a timeout or an age.
 */
export class ChargingCalloutDeclineNotifier {
  private flushing: Promise<number> | null = null;
  private timer?: NodeJS.Timeout;
  private readonly shutdownController = new AbortController();

  constructor(
    private readonly store: ChargingCalloutStore,
    private readonly config: DeclineNotifierConfig,
    private readonly logger: Logger<ILogObj>,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Retry loop for deployments: restarts and failed deliveries are recovered from the durable rows. */
  start(intervalMs = 15_000): void {
    if (this.timer || this.shutdownController.signal.aborted) return;
    this.timer = setInterval(
      () =>
        void this.flush().catch(() => this.logger.error('Could not flush real-time callout declines')),
      intervalMs,
    );
    this.timer.unref?.(); // first pass after one interval: at boot the schema may not be synced yet
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async shutdown(): Promise<void> {
    this.stop();
    this.shutdownController.abort(new Error('Decline notifier shutting down'));
    await this.flushing;
  }

  /** One pass over due declines; concurrent calls share one pass. Returns the number delivered. */
  flush(limit = 25): Promise<number> {
    if (this.shutdownController.signal.aborted) return Promise.resolve(0);
    this.flushing ??= this.run(limit).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async run(limit: number): Promise<number> {
    let delivered = 0;
    for (const row of await this.store.dueDeclines(this.clock(), limit)) {
      if (this.shutdownController.signal.aborted) break;
      if (await this.deliver(row)) delivered += 1;
    }
    return delivered;
  }

  private async deliver(row: ChargingCalloutRow): Promise<boolean> {
    const tenant = this.config.tenantMap[String(row.tenantId)];
    if (
      !this.config.adapterBaseUrl ||
      !this.config.webhookToken ||
      !tenant ||
      !row.coreEvidenceRef
    ) {
      await this.fail(row, !tenant ? 'NO_TENANT_MAPPING' : 'DECLINE_TRANSPORT_NOT_CONFIGURED');
      return false;
    }
    const url = new URL(
      `/v1/charging/admission-callouts/${encodeURIComponent(row.id)}/decline`,
      this.config.adapterBaseUrl,
    );
    url.searchParams.set('token', this.config.webhookToken);
    let failureReason = 'ADAPTER_UNREACHABLE';
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          schemaVersion: '1.0.0',
          tenantId: tenant,
          coreEvidenceRef: row.coreEvidenceRef,
        }),
        signal: AbortSignal.any([
          this.shutdownController.signal,
          AbortSignal.timeout(this.config.declineRequestTimeoutMs),
        ]),
      });
      if (res.status === 200) {
        failureReason = 'ADAPTER_DECLINE_RESPONSE_UNREADABLE';
        const acknowledgment: unknown = await res.json();
        if (
          !acknowledgment ||
          typeof acknowledgment !== 'object' ||
          (acknowledgment as { fenced?: unknown }).fenced !== true
        ) {
          await this.fail(row, 'ADAPTER_DECLINE_NOT_FENCED');
          return false;
        }
        failureReason = 'DECLINE_DELIVERY_RECORD_FAILED';
        await this.store.markDeclineDelivered(row.id, this.clock());
        return true;
      }
      await this.fail(row, `ADAPTER_HTTP_${res.status}`);
    } catch {
      // Shutdown is not a failed delivery attempt. Keep the durable receipt due
      // for the next process, without consuming retries or releasing any slot.
      if (this.shutdownController.signal.aborted) return false;
      await this.fail(row, failureReason);
    }
    return false;
  }

  private async fail(row: ChargingCalloutRow, reason: string): Promise<void> {
    const attempts = row.declineAttempts + 1;
    const abandoned = attempts >= this.config.declineMaxAttempts;
    const delay = Math.min(
      this.config.declineRetryBaseMs * 2 ** Math.min(attempts, 20),
      this.config.declineRetryMaxMs,
    );
    this.logger.warn(
      `decline receipt ${row.id} not delivered (${reason}), attempt ${attempts}${abandoned ? ', abandoned' : ''}`,
    );
    await this.store.recordDeclineFailure(
      row.id,
      reason,
      abandoned ? null : new Date(this.clock().getTime() + delay),
      abandoned,
    );
  }
}

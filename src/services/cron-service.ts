import { CourierRegistry } from "../couriers/registry.js";
import { OrderNotificationStore } from "../db/types.js";
import { isPickupReminderEligible } from "../holidays/bg-business-days.js";
import { log } from "../logger.js";
import { NotificationService } from "./notification-service.js";

export interface CronRunSummary {
  polledShipments: number;
  handoverNotificationsSent: number;
  remindersChecked: number;
  remindersSent: number;
  remindersCancelledCollected: number;
  retriesAttempted: number;
  errors: string[];
}

export class NotificationCronService {
  constructor(
    private readonly store: OrderNotificationStore,
    private readonly couriers: CourierRegistry,
    private readonly notifications: NotificationService
  ) {}

  async run(now = new Date()): Promise<{ jobRunId: string; summary: CronRunSummary }> {
    const jobRun = await this.store.createJobRun("order_notifications_sync");
    const summary: CronRunSummary = {
      polledShipments: 0,
      handoverNotificationsSent: 0,
      remindersChecked: 0,
      remindersSent: 0,
      remindersCancelledCollected: 0,
      retriesAttempted: 0,
      errors: [],
    };

    try {
      // 1. Poll active shipments across configured couriers
      const activeShipments = await this.store.listActiveShipmentsForPolling(100);
      for (const shipment of activeShipments) {
        const adapter = this.couriers.get(shipment.courier);
        if (!adapter || !adapter.isConfigured()) continue;

        try {
          const result = await adapter.trackShipment(shipment.waybill_number);
          if (!result) continue;
          summary.polledShipments += 1;

          const applied = await this.notifications.applyCourierTrackingUpdate(shipment, result, now);
          if (applied.dispatchedNotificationTriggered) {
            summary.handoverNotificationsSent += 1;
          }
          summary.remindersCancelledCollected += applied.cancelledReminders;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push(`poll:${shipment.courier}:${shipment.waybill_number}: ${msg}`);
          log("error", "cron.poll_shipment_failed", {
            courier: shipment.courier,
            waybillNumber: shipment.waybill_number,
            error: msg,
          });
        }
      }

      // 2. Check uncollected parcels eligible for 5-business-day pickup reminder
      const requiredDaysRaw = await this.store.getSetting("pickup_reminder_business_days");
      const requiredBusinessDays = requiredDaysRaw
        ? Math.max(1, Number.parseInt(requiredDaysRaw, 10) || 5)
        : 5;

      const readyShipments = await this.store.listReadyUncollectedShipments();
      for (const shipment of readyShipments) {
        if (!shipment.ready_for_collection_at) continue;
        if (!isPickupReminderEligible(shipment.ready_for_collection_at, now, requiredBusinessDays)) {
          continue;
        }

        summary.remindersChecked += 1;

        // Skip if reminder was already sent (idempotent fast path)
        const alreadySent = await this.store.hasNonCancelledNotification(
          shipment.order_id,
          "pickup_reminder"
        );
        if (alreadySent) continue;

        // ALWAYS re-check latest live courier status before sending reminder
        const adapter = this.couriers.get(shipment.courier);
        if (adapter && adapter.isConfigured()) {
          try {
            const latest = await adapter.trackShipment(shipment.waybill_number);
            if (latest) {
              const applied = await this.notifications.applyCourierTrackingUpdate(shipment, latest, now);
              summary.remindersCancelledCollected += applied.cancelledReminders;
              if (
                latest.collectedAt ||
                latest.currentStatus === "collected" ||
                latest.currentStatus === "delivered" ||
                latest.currentStatus === "returned" ||
                latest.currentStatus === "cancelled"
              ) {
                log("info", "cron.reminder_skipped_now_collected", {
                  orderId: shipment.order_id,
                  status: latest.currentStatus,
                });
                continue;
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            summary.errors.push(`recheck:${shipment.courier}:${shipment.waybill_number}: ${msg}`);
            // Do not send reminder if live status verification failed
            continue;
          }
        }

        const outcome = await this.notifications.sendOrderNotification({
          orderId: shipment.order_id,
          type: "pickup_reminder",
          now,
        });
        if (outcome.sent) {
          summary.remindersSent += 1;
        }
      }

      // 3. Retry transient failed notifications whose next_retry_at has elapsed
      const retryQueue = await this.store.listNotificationsForRetry(now, 50);
      for (const notif of retryQueue) {
        try {
          await this.notifications.retryFailedNotification(notif.id, now);
          summary.retriesAttempted += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push(`retry:${notif.id}: ${msg}`);
        }
      }

      await this.store.finishJobRun(jobRun.id, "completed", summary as unknown as Record<string, unknown>);
      log("info", "cron.completed", summary as unknown as Record<string, unknown>);
      return { jobRunId: jobRun.id, summary };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.finishJobRun(jobRun.id, "failed", summary as unknown as Record<string, unknown>, msg);
      log("error", "cron.failed", { error: msg });
      throw err;
    }
  }
}

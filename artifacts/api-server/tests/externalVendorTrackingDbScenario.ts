/**
 * Shared database isolation and fake-vendor helpers for the external vendor
 * history integration test and its concurrent worker processes.
 *
 * Isolation: every connection's search_path is pinned to a throwaway schema
 * that contains copies of only the tables the import touches. Unqualified
 * queries therefore cannot resolve to the live public tables, and none of the
 * copied tables use sequences (all ids are gen_random_uuid()).
 */
import type { SSOrderInfo } from "@workspace/ss-activewear";

export const TABLES = ["external_vendor_orders", "vendor_orders", "pv_orders"] as const;

/** Must be applied before @workspace/db is first imported. */
export function pinDatabaseToSchema(schema: string) {
  if (!/^evt_test_[a-z0-9]+$/.test(schema)) throw new Error(`Refusing unexpected test schema ${schema}`);
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
}

export type CallLog = string[];

export function ssOrder(orderNumber: string, extra: Partial<SSOrderInfo> = {}): SSOrderInfo {
  return {
    orderNumber, poNumber: null, orderDate: "2026-12-08T10:00:00", warehouse: null, deliveryStatus: null,
    orderStatus: "In Progress", trackingNumber: null, shippingCarrier: null, shippingMethod: null, shipDate: null,
    ...extra,
  };
}

export type SanmarOrder = {
  statuses?: string[];
  factoryOrderNumbers?: string[];
  packages?: { orderNumber?: string; trackingNumber?: string; carrier?: string }[];
  warehouses?: string[];
  missing?: boolean;
};

export type Scenario = {
  ss?: {
    recent?: SSOrderInfo[];
    recentError?: string;
    /** Detail returned by getOrders(reference); a string is thrown as an error. */
    details?: Record<string, SSOrderInfo[] | string>;
  };
  sanmar?: {
    history?: { poNumber: string; orderNumber: string | null }[];
    historyError?: string;
    /** Keyed by PO number, or by sales order number for "SO:" lookups. */
    orders?: Record<string, SanmarOrder | string>;
  };
  /** Per-call latency, so overlapping workers reach the database together. */
  delayMs?: number;
};

const pause = (ms?: number) => (ms ? new Promise(r => setTimeout(r, ms)) : Promise.resolve());

/** Installs read-only fakes. Only the methods listed here exist on the clients. */
export function installFakes(scenario: Scenario): CallLog {
  const calls: CallLog = [];
  const sanmarLookup = (id: string, type: number) => {
    const entry = scenario.sanmar?.orders?.[id];
    if (typeof entry === "string") throw new Error(entry);
    if (!entry) throw new Error(`Unscripted SanMar lookup ${id} (type ${type})`);
    return entry;
  };
  (globalThis as { __externalVendorFakes?: unknown }).__externalVendorFakes = {
    ss: {
      async getRecentOrders(since: Date) {
        calls.push(`ss.getRecentOrders`);
        assertDate(since);
        await pause(scenario.delayMs);
        if (scenario.ss?.recentError) throw new Error(scenario.ss.recentError);
        return { found: true, orders: scenario.ss?.recent ?? [] };
      },
      async getOrders(reference: string) {
        calls.push(`ss.getOrders:${reference}`);
        await pause(scenario.delayMs);
        const detail = scenario.ss?.details?.[reference];
        if (typeof detail === "string") throw new Error(detail);
        if (!detail) throw new Error(`Unscripted S&S lookup ${reference}`);
        return { found: detail.length > 0, orders: detail };
      },
    },
    sanmar: {
      async getRecentlyUpdatedOrders(since: Date) {
        calls.push(`sanmar.getRecentlyUpdatedOrders`);
        assertDate(since);
        await pause(scenario.delayMs);
        if (scenario.sanmar?.historyError) throw new Error(scenario.sanmar.historyError);
        return scenario.sanmar?.history ?? [];
      },
      async getOrderStatus(id: string, type: 1 | 2) {
        calls.push(`sanmar.getOrderStatus:${id}:${type}`);
        await pause(scenario.delayMs);
        const o = sanmarLookup(id, type);
        return {
          found: !o.missing,
          details: (o.statuses ?? []).map((statusName, i) => ({ statusName, factoryOrderNumber: o.factoryOrderNumbers?.[i] ?? null })),
        };
      },
      async getShipmentNotification(id: string, type: 1 | 2) {
        calls.push(`sanmar.getShipmentNotification:${id}:${type}`);
        await pause(scenario.delayMs);
        const o = sanmarLookup(id, type);
        return {
          found: !o.missing, complete: false, warehouses: o.warehouses ?? [],
          packages: (o.packages ?? []).map(p => ({ orderNumber: p.orderNumber ?? null, trackingNumber: p.trackingNumber ?? null, carrier: p.carrier ?? null })),
        };
      },
    },
  };
  return calls;
}

function assertDate(d: Date) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new Error("History lookup window is not a valid date");
}

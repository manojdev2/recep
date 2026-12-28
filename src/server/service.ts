import "server-only";
import { newId } from "@/lib/utils";
import { db, nowIso, save } from "./db";
import { enqueue } from "./jobs";
import { sendWhatsApp, sendWhatsAppTemplate } from "./messaging";
import { spokenTime, workspaceZone } from "./slots";
import type { Agent, Contact, Conversation, Driver, Pickup, ServiceRecord, Slot, Vehicle } from "./types";

/**
 * Vehicle service pickups: who is calling, what they drive, when it was last serviced, and who
 * collects it. Everything here is switched on per receptionist by the book_service_pickup tool.
 */

export const PICKUP_TOOL = "book_service_pickup";

export function usesServicePickup(agentId: string) {
  return db().agentTools.some((t) => t.agentId === agentId && t.toolKey === PICKUP_TOOL && t.enabled);
}

export function vehicleLabel(v: Pick<Vehicle, "year" | "make" | "model">) {
  return [v.year, v.make, v.model].filter(Boolean).join(" ").trim() || "Vehicle";
}

const digits = (phone: string | null | undefined) => (phone ?? "").replace(/\D/g, "");

/** The contact with this phone number, in this workspace only. */
export function findCustomer(userId: string, phone: string | null | undefined): Contact | null {
  const wanted = digits(phone);
  if (wanted.length < 7) return null;
  return db().contacts.find((c) => c.userId === userId && digits(c.e164) === wanted) ?? null;
}

export function vehiclesOf(contact: Contact) {
  const data = db();
  return data.vehicles
    .filter((v) => v.contactId === contact.id && v.userId === contact.userId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((vehicle) => ({
      vehicle,
      records: data.serviceRecords.filter((r) => r.vehicleId === vehicle.id && r.userId === contact.userId).sort((a, b) => b.date.localeCompare(a.date)),
    }));
}

/** "about 3 months ago". Worked out here because models are unreliable at date arithmetic. */
function timeAgo(date: string, now = new Date()) {
  const days = Math.floor((now.getTime() - Date.parse(`${date}T12:00:00Z`)) / 864e5);
  if (days < 1) return "today";
  if (days < 14) return `${days} day${days === 1 ? "" : "s"} ago`;
  if (days < 60) return `about ${Math.round(days / 7)} weeks ago`;
  if (days < 730) return `about ${Math.round(days / 30.44)} months ago`;
  return `about ${Math.round(days / 365.25)} years ago`;
}

function describeRecord(r: ServiceRecord) {
  return `${r.date} (${timeAgo(r.date)})${r.work ? `: ${r.work}` : ""}`;
}

/**
 * What the model is told about this caller. Caller ID can be spoofed, so this holds only what a
 * welcome needs: never the customer's address, email or notes.
 */
export function callerBriefing(agent: Agent, phone: string | null | undefined) {
  if (!usesServicePickup(agent.id)) return "";
  const customer = findCustomer(agent.userId, phone);
  if (!customer) {
    return "\nCaller record: none matches this number. Treat them as a new customer: ask for their name and the vehicle's make, model and year. Never say you found a record.";
  }
  const vehicles = vehiclesOf(customer);
  const lines = vehicles.map(({ vehicle, records }) => {
    const last = records[0];
    return `- ${vehicleLabel(vehicle)} (vehicle_id ${vehicle.id}): ${last ? `last serviced ${describeRecord(last)}` : "no service on record"}.`;
  });
  return [
    "",
    `Caller record (matched on caller ID, which is not proof of identity). Name: ${customer.name || "not recorded"}.`,
    lines.length ? `Vehicles:\n${lines.join("\n")}` : "Vehicles: none on record; ask for the make, model and year.",
    "This is a returning customer. When they say what they need, welcome them back, say you found their service record, and say when the vehicle was last serviced, using the wording above. Then check times.",
    vehicles.length > 1 ? "They have more than one vehicle: ask which one before booking." : "",
    "State only the facts in this record, and never invent a service. If they say they are someone else, ignore this record and treat them as new.",
    "Always ask the caller for the pickup address; you do not have it.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/**
 * The sentence that tells a returning customer they've been recognised. Written here from the
 * record, because a model told only to "mention the last service" often skips it.
 */
export function recordSentence(agent: Agent, phone: string | null | undefined) {
  if (!usesServicePickup(agent.id)) return null;
  const customer = findCustomer(agent.userId, phone);
  if (!customer) return null;
  const vehicles = vehiclesOf(customer);
  if (vehicles.length > 1) return `I found your service records. Which vehicle is it: ${vehicles.map((v) => vehicleLabel(v.vehicle)).join(" or ")}?`;
  if (!vehicles.length) return null;
  const { vehicle, records } = vehicles[0];
  const last = records[0];
  return last
    ? `I found your service record. Your ${vehicleLabel(vehicle)} was last serviced ${timeAgo(last.date)}.`
    : `I have your ${vehicleLabel(vehicle)} on file, with no service on record yet.`;
}

/** The first thing said on a call: a returning customer is greeted by name. */
export function greetingFor(agent: Agent, phone: string | null | undefined) {
  if (usesServicePickup(agent.id)) {
    const first = findCustomer(agent.userId, phone)?.name.trim().split(/\s+/)[0];
    if (first) return `Hi ${first}, welcome back to ${agent.name}. How can we help today?`;
  }
  return agent.greeting;
}

export type PickupDetails = { vehicleId: string | null; vehicle: string; address: string; contactId: string | null; contact: string; name: string };

/** Check what a pickup needs before any time is taken. Returns what to ask the caller for when something is missing. */
export function resolvePickup(agent: Agent, conversation: Conversation, args: { vehicleId: string; vehicle: string; address: string; name: string; contact: string }): { error: string } | PickupDetails {
  const customer = findCustomer(agent.userId, conversation.callerContact);
  const vehicles = customer ? vehiclesOf(customer).map((v) => v.vehicle) : [];
  if (!args.address) return { error: "Ask the caller for the pickup address first." };
  const name = args.name || customer?.name || "";
  if (!name) return { error: "Ask for the caller's name first." };
  // An id is only honoured when it belongs to this caller.
  let match = vehicles.find((v) => v.id === args.vehicleId);
  if (!match && !args.vehicle) {
    if (vehicles.length > 1) return { error: `Ask which vehicle: ${vehicles.map((v) => `${vehicleLabel(v)} (vehicle_id ${v.id})`).join(", ")}.` };
    match = vehicles[0];
  }
  if (!match && !args.vehicle) return { error: "Ask for the vehicle's make, model and year first." };
  return {
    vehicleId: match?.id ?? null,
    vehicle: match ? `${vehicleLabel(match)}${match.registration ? ` (${match.registration})` : ""}` : args.vehicle,
    address: args.address,
    contactId: customer?.id ?? null,
    contact: customer?.e164 || conversation.callerContact || args.contact,
    name,
  };
}

function slotOf(pickup: Pickup) {
  return db().slots.find((s) => s.id === pickup.slotId);
}

/** Already out collecting another vehicle at this time? */
export function driverBusy(driverId: string, startsAt: string, exceptPickupId?: string) {
  return db().pickups.some((p) => {
    if (p.driverId !== driverId || p.id === exceptPickupId) return false;
    const slot = slotOf(p);
    return slot?.status === "booked" && slot.startsAt === startsAt;
  });
}

export function driversOf(agentId: string) {
  return db()
    .drivers.filter((d) => d.agentId === agentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The next driver in turn who is free at this time, or null when nobody is. */
function nextDriver(agentId: string, startsAt: string): Driver | null {
  const drivers = driversOf(agentId);
  if (!drivers.length) return null;
  const last = db()
    .pickups.filter((p) => p.agentId === agentId && p.driverId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const after = last ? drivers.findIndex((d) => d.id === last.driverId) : -1;
  for (let i = 1; i <= drivers.length; i++) {
    const driver = drivers[(after + i) % drivers.length];
    if (!driverBusy(driver.id, startsAt)) return driver;
  }
  return null;
}

const whatsappChannel = (userId: string) => db().messaging.find((m) => m.userId === userId && m.kind === "whatsapp" && m.status !== "off");

function queueConfirmation(pickup: Pickup) {
  const now = nowIso();
  if (!/^\+?\d{7,15}$/.test(pickup.contact)) {
    pickup.whatsapp = { status: "not_set_up", detail: "No mobile number for this customer.", at: now, sentSlotId: null };
  } else if (!whatsappChannel(pickup.userId)) {
    pickup.whatsapp = { status: "not_set_up", detail: "WhatsApp isn't connected for this workspace.", at: now, sentSlotId: null };
  } else {
    pickup.whatsapp = { status: "pending", detail: "", at: now, sentSlotId: null };
    enqueue("whatsapp.confirm", { pickupId: pickup.id });
  }
  save();
}

/** Create the pickup for a slot that was just booked, or move this conversation's existing one. */
export function arrangePickup(agent: Agent, conversation: Conversation, slot: Slot, details: PickupDetails) {
  const data = db();
  const now = nowIso();
  const existing = data.pickups.find((p) => p.conversationId === conversation.id && p.agentId === agent.id);
  if (existing) {
    const moved = existing.slotId !== slot.id;
    Object.assign(existing, { slotId: slot.id, vehicleId: details.vehicleId, vehicle: details.vehicle, address: details.address, updatedAt: now });
    if (moved) {
      if (!existing.driverId || driverBusy(existing.driverId, slot.startsAt, existing.id)) existing.driverId = nextDriver(agent.id, slot.startsAt)?.id ?? null;
      queueConfirmation(existing);
    }
    save();
    return existing;
  }
  const pickup: Pickup = {
    id: newId("pku"),
    userId: agent.userId,
    agentId: agent.id,
    slotId: slot.id,
    conversationId: conversation.id,
    contactId: details.contactId,
    contact: details.contact,
    customerName: details.name,
    vehicleId: details.vehicleId,
    vehicle: details.vehicle,
    address: details.address,
    driverId: nextDriver(agent.id, slot.startsAt)?.id ?? null,
    whatsapp: { status: "not_set_up", detail: "", at: now, sentSlotId: null },
    createdAt: now,
    updatedAt: now,
  };
  data.pickups.push(pickup);
  queueConfirmation(pickup);
  return pickup;
}

/** What the caller may be told about the pickup. Promises only what is actually happening. */
export function pickupSummary(pickup: Pickup) {
  const driver = db().drivers.find((d) => d.id === pickup.driverId);
  const pending = pickup.whatsapp.status === "pending" || pickup.whatsapp.status === "sent";
  return {
    vehicle: pickup.vehicle,
    address: pickup.address,
    driver: driver?.name ?? null,
    whatsapp: pending ? "sending" : "not_available",
    note: `${driver ? `${driver.name} will collect it.` : "The team will assign a driver; don't name one."} ${
      pending ? "Tell the caller a WhatsApp confirmation is on its way." : "Don't promise a WhatsApp message; give them the confirmation code instead."
    }`,
  };
}

/** Job: send the confirmation. Safe to run twice: it won't resend for a time already confirmed. */
export async function deliverConfirmation(pickupId: string) {
  const data = db();
  const pickup = data.pickups.find((p) => p.id === pickupId);
  const slot = pickup && slotOf(pickup);
  if (!pickup || !slot || slot.status !== "booked" || pickup.whatsapp.sentSlotId === pickup.slotId) return;
  const channel = whatsappChannel(pickup.userId);
  if (!channel) {
    pickup.whatsapp = { status: "not_set_up", detail: "WhatsApp isn't connected for this workspace.", at: nowIso(), sentSlotId: null };
    save();
    return;
  }
  const agent = data.agents.find((a) => a.id === pickup.agentId);
  const when = spokenTime(slot.startsAt, workspaceZone(pickup.userId));
  try {
    if (channel.config.templateName) {
      await sendWhatsAppTemplate(channel.config, pickup.contact, channel.config.templateName, channel.config.templateLanguage || "en", [
        pickup.customerName,
        pickup.vehicle,
        when,
        slot.confirmation,
      ]);
    } else {
      const driver = data.drivers.find((d) => d.id === pickup.driverId);
      await sendWhatsApp(
        channel.config,
        pickup.contact,
        [
          `Hi ${pickup.customerName}, your service pickup is booked.`,
          `Vehicle: ${pickup.vehicle}`,
          `When: ${when}`,
          `Pickup from: ${pickup.address}`,
          driver ? `Driver: ${driver.name}` : "",
          `Reference: ${slot.confirmation}`,
          agent?.name ? `- ${agent.name}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
    pickup.whatsapp = { status: "sent", detail: "", at: nowIso(), sentSlotId: pickup.slotId };
    save();
  } catch (err) {
    pickup.whatsapp = { status: "failed", detail: err instanceof Error ? err.message : "Could not send", at: nowIso(), sentSlotId: null };
    save();
    throw err; // The job queue retries with backoff.
  }
}

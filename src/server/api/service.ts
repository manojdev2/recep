import "server-only";
import { newId } from "@/lib/utils";
import { parseVehicleRows, parseRowsFromText } from "../contact-parse";
import { db, nowIso, save } from "../db";
import { mutation, query, RpcError } from "../rpc";
import { driverBusy, driversOf, vehiclesOf } from "../service";

const clip = (v: unknown, max = 120) => String(v ?? "").trim().slice(0, max);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validPastDate(date: string) {
  return ISO_DATE.test(date) && !Number.isNaN(Date.parse(date)) && Date.parse(date) <= Date.now();
}

function ownedAgent(agentId: string, userId: string) {
  const agent = db().agents.find((a) => a.id === agentId && a.userId === userId);
  if (!agent) throw new RpcError("This receptionist is gone.", 404);
  return agent;
}

export const service = {
  /** One contact's vehicles and service history. */
  customer: query((contactId: string, { user }) => {
    const contact = db().contacts.find((c) => c.id === contactId && c.userId === user.id);
    return contact ? vehiclesOf(contact) : [];
  }),

  saveVehicle: mutation((input: { id?: string; contactId: string; make: string; model: string; year?: string; registration?: string }, { user }) => {
    const data = db();
    if (!data.contacts.some((c) => c.id === input.contactId && c.userId === user.id)) throw new RpcError("That contact is gone.", 404);
    const fields = { make: clip(input.make), model: clip(input.model), year: clip(input.year, 4), registration: clip(input.registration, 20).toUpperCase() };
    if (!fields.make && !fields.model) throw new RpcError("Add the make or model.");
    if (input.id) {
      const v = data.vehicles.find((x) => x.id === input.id && x.userId === user.id);
      if (!v) throw new RpcError("That vehicle is gone.", 404);
      Object.assign(v, fields);
      save();
      return { id: v.id };
    }
    const id = newId("veh");
    data.vehicles.push({ id, userId: user.id, contactId: input.contactId, ...fields, createdAt: nowIso() });
    save();
    return { id };
  }),

  removeVehicle: mutation((id: string, { user }) => {
    const data = db();
    data.vehicles = data.vehicles.filter((v) => !(v.id === id && v.userId === user.id));
    data.serviceRecords = data.serviceRecords.filter((r) => !(r.vehicleId === id && r.userId === user.id));
    save();
    return { ok: true };
  }),

  saveRecord: mutation((input: { vehicleId: string; date: string; work: string }, { user }) => {
    const data = db();
    if (!data.vehicles.some((v) => v.id === input.vehicleId && v.userId === user.id)) throw new RpcError("That vehicle is gone.", 404);
    if (!validPastDate(input.date)) throw new RpcError("Use a past date, like 2026-08-02.");
    const id = newId("svc");
    data.serviceRecords.push({ id, userId: user.id, vehicleId: input.vehicleId, date: input.date, work: clip(input.work, 200), createdAt: nowIso() });
    save();
    return { id };
  }),

  removeRecord: mutation((id: string, { user }) => {
    const data = db();
    data.serviceRecords = data.serviceRecords.filter((r) => !(r.id === id && r.userId === user.id));
    save();
    return { ok: true };
  }),

  drivers: query((agentId: string, { user }) => {
    ownedAgent(agentId, user.id);
    return driversOf(agentId);
  }),

  saveDriver: mutation((input: { agentId: string; name: string }, { user }) => {
    ownedAgent(input.agentId, user.id);
    const name = clip(input.name, 80);
    if (!name) throw new RpcError("Add the driver's name.");
    const id = newId("drv");
    db().drivers.push({ id, userId: user.id, agentId: input.agentId, name, createdAt: nowIso() });
    save();
    return { id };
  }),

  /** Their pickups go back to unassigned, so nothing still names someone who has left. */
  removeDriver: mutation((id: string, { user }) => {
    const data = db();
    data.drivers = data.drivers.filter((d) => !(d.id === id && d.userId === user.id));
    for (const p of data.pickups) if (p.driverId === id && p.userId === user.id) p.driverId = null;
    save();
    return { ok: true };
  }),

  assignDriver: mutation((input: { pickupId: string; driverId: string | null }, { user }) => {
    const data = db();
    const pickup = data.pickups.find((p) => p.id === input.pickupId && p.userId === user.id);
    if (!pickup) throw new RpcError("That pickup is gone.", 404);
    if (input.driverId) {
      const driver = data.drivers.find((d) => d.id === input.driverId && d.agentId === pickup.agentId && d.userId === user.id);
      if (!driver) throw new RpcError("That driver is gone.", 404);
      const slot = data.slots.find((s) => s.id === pickup.slotId);
      if (slot && driverBusy(driver.id, slot.startsAt, pickup.id)) throw new RpcError(`${driver.name} already has a pickup at that time.`);
    }
    pickup.driverId = input.driverId;
    pickup.updatedAt = nowIso();
    save();
    return { ok: true };
  }),

  /** Bring customers, vehicles and their last service over from a spreadsheet. Safe to run twice. */
  importVehicles: mutation((input: { text: string }, { user }) => {
    const parsed = parseVehicleRows(parseRowsFromText(input.text ?? ""));
    const data = db();
    const now = nowIso();
    let vehicles = 0;
    let records = 0;
    let badDates = 0;
    for (const row of parsed.rows) {
      let contact = data.contacts.find((c) => c.userId === user.id && c.e164 === row.e164);
      if (!contact) {
        contact = { id: newId("ctc"), userId: user.id, name: row.name, e164: row.e164, email: "", company: "", notes: "", tags: "", dnc: false, isSample: false, createdAt: now };
        data.contacts.push(contact);
      }
      const contactId = contact.id;
      const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
      let vehicle = data.vehicles.find(
        (v) => v.contactId === contactId && (row.registration ? same(v.registration, row.registration) : same(v.make, row.make) && same(v.model, row.model)),
      );
      if (!vehicle) {
        vehicle = { id: newId("veh"), userId: user.id, contactId, make: clip(row.make), model: clip(row.model), year: clip(row.year, 4), registration: clip(row.registration, 20).toUpperCase(), createdAt: now };
        data.vehicles.push(vehicle);
        vehicles++;
      }
      if (!row.date) continue;
      if (!validPastDate(row.date)) {
        badDates++;
        continue;
      }
      const vehicleId = vehicle.id;
      if (!data.serviceRecords.some((r) => r.vehicleId === vehicleId && r.date === row.date && same(r.work, row.work))) {
        data.serviceRecords.push({ id: newId("svc"), userId: user.id, vehicleId, date: row.date, work: clip(row.work, 200), createdAt: now });
        records++;
      }
    }
    save();
    return { vehicles, records, badDates, skipped: parsed.skipped, missingCountryCode: parsed.missingCountryCode };
  }),
};

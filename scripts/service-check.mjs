// End-to-end check of the returning-customer service pickup flow.
//
//   npm run test:service
//
// Start the server first, on a throwaway store and with a local stand-in for Meta's WhatsApp API:
//   DATABASE_URL= DATA_DIR=<temp dir> DEMO_MODE=false VOICE_RELAY_SECRET=service-check \
//   WHATSAPP_API_BASE=http://127.0.0.1:3199 PORT=3100 APP_URL=http://localhost:3100 npm run dev
// and run with BASE=http://localhost:3100. It refuses to run against Postgres, because it signs up
// accounts and books times. SKIP_MODEL=1 skips the conversation that spends model credit.
import crypto from "node:crypto";
import { createServer } from "node:http";

const B = process.env.BASE || "http://localhost:3100";
const SECRET = process.env.VOICE_RELAY_SECRET || "service-check";
const STUB_PORT = Number(process.env.STUB_PORT || 3199);
const ZONE = "Asia/Kolkata";

const results = [];
const ok = (name, cond, detail = "") => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  — ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 400)}`}`);
};

// ---------- a stand-in for Meta's WhatsApp API ----------
const sent = [];
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const msg = JSON.parse(body || "{}");
    // Numbers ending 9999 are refused, like a number that isn't on WhatsApp.
    if (String(msg.to).endsWith("9999")) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Recipient is not a valid WhatsApp user" } }));
    }
    sent.push({ auth: req.headers.authorization, url: req.url, ...msg });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ messages: [{ id: "wamid.test" }] }));
  });
});
await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));

function client() {
  let cookie = "";
  const req = async (path, init = {}) => {
    const res = await fetch(B + path, { ...init, headers: { "content-type": "application/json", cookie, ...(init.headers || {}) }, redirect: "manual" });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  };
  const call = async (group, name, input) => {
    const r = await req(`/api/fn/${group}/${name}`, { method: "POST", body: input === undefined ? "" : JSON.stringify(input) });
    return r.body && typeof r.body === "object" && "error" in r.body ? { error: r.body.error, status: r.status } : { result: r.body?.result, status: r.status };
  };
  return { req, call };
}

// What the live-call relay does: it asks these two routes for the prompt and for each tool call.
const relay = async (path, body) => {
  const res = await fetch(`${B}/api/voice/${path}`, { method: "POST", headers: { "content-type": "application/json", "x-relay-secret": SECRET }, body: JSON.stringify(body) });
  return res.json();
};
const session = (call) => relay("session", { call, token: crypto.createHmac("sha256", SECRET).update(call).digest("base64url").slice(0, 32) });
const tool = (call, name, args) => relay("tool", { call, name, args });
const waitFor = async (check, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
};
const isoDaysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

const health = await client().req("/api/health");
if (health.status !== 200 || health.body?.store === "postgres") {
  console.error(`Refusing to run: the server's store is ${health.body?.store ?? "unreachable"}. Use a throwaway store (see the top of this file).`);
  process.exit(2);
}

const stamp = Date.now();
await client().req("/api/auth/sign-up", { method: "POST", body: JSON.stringify({ name: "Operator", email: `operator${stamp}@example.com`, password: "password123" }) });

async function workspace(label) {
  const c = client();
  const email = `${label}${stamp}@example.com`;
  const r = await c.req("/api/auth/sign-up", { method: "POST", body: JSON.stringify({ name: label, email, password: "password123" }) });
  ok(`setup: ${label} signs up`, r.status === 200, r.body);
  const agent = await c.call("agents", "create", { templateKey: "auto-pickup" });
  ok(`setup: ${label} creates a Service pickup receptionist`, agent.result?.id, agent);
  const agentId = agent.result.id;
  await c.call("hours", "setTimeZone", { timeZone: ZONE });
  const windows = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startMin: 9 * 60, endMin: 17 * 60 }));
  const hours = await c.call("hours", "save", { agentId, windows, slotMinutes: 60, horizonDays: 14, perSlot: 3 });
  ok(`setup: ${label} sets opening hours`, !hours.error, hours);
  const live = await c.call("agents", "update", { id: agentId, status: "live" });
  ok(`setup: ${label} goes live`, !live.error, live);
  return { c, agentId, email };
}

const A = await workspace("garage");
const { c: owner, agentId } = A;

// ---------- customers ----------
const addContact = async (c, name, e164) => (await c.call("contacts", "save", { name, e164, email: "secret-email@example.com", notes: "SECRET-NOTE gate code 4411" })).result?.id;
const priya = await addContact(owner, "Priya Shah", "+919876500001");
const arun = await addContact(owner, "Arun Mehta", "+919876500002");
const refused = await addContact(owner, "Refused Number", "+919876509999");
const addVehicle = async (c, contactId, make, model, year, registration) => (await c.call("service", "saveVehicle", { contactId, make, model, year, registration })).result?.id;
const city = await addVehicle(owner, priya, "Honda", "City", "2019", "gj01ab1234");
await addVehicle(owner, arun, "Maruti", "Swift", "2021", "GJ01CD1111");
const creta = await addVehicle(owner, arun, "Hyundai", "Creta", "2023", "GJ01EF2222");
await addVehicle(owner, refused, "Tata", "Nexon", "2022", "GJ01GH3333");
ok("vehicles: saved, registration uppercased", (await owner.call("service", "customer", priya)).result?.[0]?.vehicle.registration === "GJ01AB1234");
await owner.call("service", "saveRecord", { vehicleId: city, date: isoDaysAgo(400), work: "Oil change" });
const rec = await owner.call("service", "saveRecord", { vehicleId: city, date: isoDaysAgo(92), work: "Full service" });
ok("history: a service record saves", rec.result?.id, rec);
ok("history: a future date is refused", (await owner.call("service", "saveRecord", { vehicleId: city, date: "2099-01-01", work: "x" })).error);

// ---------- drivers and WhatsApp ----------
const ravi = (await owner.call("service", "saveDriver", { agentId, name: "Ravi" })).result?.id;
const meena = (await owner.call("service", "saveDriver", { agentId, name: "Meena" })).result?.id;
ok("drivers: two added", ravi && meena);
const channel = await owner.call("tools", "saveMessaging", { kind: "whatsapp", label: "WhatsApp", config: { phoneNumberId: "555", token: "test-token" } });
ok("whatsapp: channel connected", channel.result?.status === "connected", channel);

// ---------- what the model is told ----------
const ring = async (c, agent, from) => (await c.call("calling", "ringIn", { agentId: agent, from })).result;
let call = await ring(owner, agentId, "+919876500001");
ok("greeting: a returning customer is welcomed by name", /welcome back/i.test(call.greeting) && call.greeting.includes("Priya"), call);
const prompt = await session(call.callId);
ok("live call: the prompt has the vehicle", prompt.instructions.includes("2019 Honda City"), prompt.instructions);
ok("live call: the prompt has the latest service, worked out in months", /last serviced .*about 3 months ago.*Full service/.test(prompt.instructions), prompt.instructions);
ok("live call: an older service isn't presented as the latest", !/last serviced .*Oil change/.test(prompt.instructions));
ok("live call: the greeting is personal", /Priya/.test(prompt.greeting), prompt.greeting);
ok("privacy: email and notes never reach the model", !/secret-email|SECRET-NOTE|4411/.test(prompt.instructions));
ok("live call: the pickup tool is offered", prompt.tools.some((t) => t.name === "book_service_pickup"));

const stranger = await ring(owner, agentId, "+919876512345");
const strangerPrompt = await session(stranger.callId);
ok("unknown caller: no record sentence", !(await tool(stranger.callId, "list_slots", { after: "tomorrow" })).say_first);
ok("unknown caller: no welcome back", !/welcome back/i.test(stranger.greeting), stranger);
ok("unknown caller: told not to claim a record", /none matches this number/.test(strangerPrompt.instructions));

// ---------- isolation between businesses ----------
const B2 = await workspace("rival");
const rivalCall = await ring(B2.c, B2.agentId, "+919876500001");
ok("isolation: another business doesn't recognise the same number", !/welcome back/i.test(rivalCall.greeting), rivalCall);
const rivalPrompt = await session(rivalCall.callId);
ok("isolation: another business's prompt has no record", !/Honda|Priya/.test(rivalPrompt.instructions));
ok("isolation: can't read another business's customer", (await B2.c.call("service", "customer", priya)).result?.length === 0);
ok("isolation: can't add to another business's customer", (await B2.c.call("service", "saveVehicle", { contactId: priya, make: "x", model: "y" })).status === 404);
ok("isolation: can't list another business's drivers", (await B2.c.call("service", "drivers", agentId)).status === 404);
await B2.c.call("service", "removeDriver", ravi);
await B2.c.call("service", "removeVehicle", city);
ok("isolation: can't remove another business's data", (await owner.call("service", "customer", priya)).result?.[0]?.vehicle.id === city && (await owner.call("service", "drivers", agentId)).result?.some((d) => d.id === ravi));

// ---------- booking rules, without the model ----------
const bookings = async (c = owner) => (await c.call("outcomes", "bookings")).result ?? [];
const open = async (id) => (await tool(id, "list_slots", { after: "tomorrow", limit: 10 })).slots ?? [];
const firstCheck = await tool(call.callId, "list_slots", { after: "tomorrow", limit: 10 });
ok("record: the first schedule check carries the last-service sentence", /2019 Honda City was last serviced about 3 months ago/.test(firstCheck.say_first ?? ""), firstCheck);
let slots = await open(call.callId);
ok("record: it's said only once on a call", !(await tool(call.callId, "list_slots", { after: "tomorrow" })).say_first);
ok("schedule: tomorrow's times are listed", slots.length > 0, slots);
const first = slots[0];

let out = await tool(call.callId, "book_service_pickup", { slot_id: first.id, vehicle_id: city });
ok("rule: no address, no booking", out.booked === false && /address/i.test(out.error), out);
ok("rule: nothing was left booked", (await bookings()).length === 0);

const arunCall = await ring(owner, agentId, "+919876500002");
const arunFirst = await tool(arunCall.callId, "list_slots", { after: "tomorrow", limit: 10 });
ok("record: two vehicles means asking which, by name", /Maruti Swift or 2023 Hyundai Creta/.test(arunFirst.say_first ?? ""), arunFirst);
const arunSlots = arunFirst.slots ?? [];
out = await tool(arunCall.callId, "book_service_pickup", { slot_id: arunSlots[1].id, address: "2 Lake Road" });
ok("rule: two vehicles means asking which", out.booked === false && /Swift/.test(out.error) && /Creta/.test(out.error), out);
out = await tool(arunCall.callId, "book_service_pickup", { slot_id: arunSlots[1].id, address: "2 Lake Road", vehicle_id: city });
ok("rule: someone else's vehicle isn't accepted", out.booked === false, out);

// ---------- the happy path ----------
out = await tool(call.callId, "book_service_pickup", { slot_id: first.id, address: "14 Market Road, Ahmedabad", reason: "Full service" });
ok("booking: a single-vehicle customer books without being asked which", out.booked === true && out.confirmation, out);
ok("booking: the vehicle is the customer's own", out.vehicle === "2019 Honda City (GJ01AB1234)", out);
ok("assignment: the first driver gets it", out.driver === "Ravi", out);
ok("whatsapp: the caller is told it's coming", out.whatsapp === "sending", out);
const msg = await waitFor(() => sent.find((m) => m.to === "919876500001"));
ok("whatsapp: the confirmation was sent to the caller", msg, sent);
ok("whatsapp: it used the business's channel", msg?.auth === "Bearer test-token" && msg?.url === "/555/messages", msg);
ok("whatsapp: it says what was booked", ["Priya Shah", "2019 Honda City", "14 Market Road", "Ravi", out.confirmation].every((t) => msg?.text?.body.includes(t)), msg);

let row = await waitFor(async () => {
  const b = (await bookings()).find((x) => x.confirmation === out.confirmation);
  return b?.pickup?.whatsapp.status === "sent" ? b : null;
});
ok("dashboard: the booking shows the pickup and WhatsApp sent", row?.pickup?.vehicle.includes("Honda City") && row?.pickup?.address.includes("14 Market Road") && row?.pickup?.driverId === ravi, row);
ok("dashboard: the booking shows the customer and reason", row?.bookedName === "Priya Shah" && row?.bookedContact === "+919876500001" && /Full service/.test(row?.reason), row);

const before = sent.length;
const again = await tool(call.callId, "book_service_pickup", { slot_id: first.id, address: "14 Market Road, Ahmedabad" });
await new Promise((r) => setTimeout(r, 500));
ok("repeat: asking twice keeps one booking", again.confirmation === out.confirmation && (await bookings()).length === 1, again);
ok("repeat: asking twice sends one message", sent.length === before);

// ---------- turns and busy drivers ----------
const arunOut = await tool(arunCall.callId, "book_service_pickup", { slot_id: arunSlots[1].id, address: "2 Lake Road", vehicle_id: creta });
ok("assignment: the next booking goes to the next driver", arunOut.booked === true && arunOut.driver === "Meena", arunOut);
ok("booking: the chosen vehicle is used", arunOut.vehicle?.includes("Creta"), arunOut);

const busyAt = arunSlots[3];
const third = [];
for (const [i, from] of ["+919876500011", "+919876500012", "+919876500013"].entries()) {
  const c = await ring(owner, agentId, from);
  await open(c.callId);
  third.push(await tool(c.callId, "book_service_pickup", { slot_id: busyAt.id, address: `${i} Busy Road`, name: `Busy ${i}`, vehicle: "2020 Kia Seltos" }));
}
ok("assignment: both drivers can be used at the same time", third[0].driver && third[1].driver && third[0].driver !== third[1].driver, third);
ok("assignment: with nobody free the booking stands, unassigned", third[2].booked === true && third[2].driver === null && /don't name one/.test(third[2].note), third[2]);
const unassigned = (await bookings()).find((b) => b.confirmation === third[2].confirmation);
const denied = await owner.call("service", "assignDriver", { pickupId: unassigned.pickup.id, driverId: ravi });
ok("dashboard: a busy driver can't be double-booked", /already has a pickup/.test(denied.error ?? ""), denied);
const freed = (await bookings()).find((b) => b.confirmation === third[0].confirmation);
ok("dashboard: a driver can be unassigned", !(await owner.call("service", "assignDriver", { pickupId: freed.pickup.id, driverId: null })).error);
ok("dashboard: then assigned to someone free", !(await owner.call("service", "assignDriver", { pickupId: unassigned.pickup.id, driverId: third[0].driver === "Ravi" ? ravi : meena })).error);
ok("isolation: can't assign another business's pickup", (await B2.c.call("service", "assignDriver", { pickupId: unassigned.pickup.id, driverId: null })).status === 404);

// ---------- moving a booking ----------
const later = arunSlots[5];
const moved = await tool(arunCall.callId, "book_service_pickup", { slot_id: later.id, address: "2 Lake Road", vehicle_id: creta, reschedule: true });
ok("move: the pickup moves when the caller asks", moved.booked === true && moved.when === later.when, moved);
const newMsg = await waitFor(() => sent.find((m) => m.to === "919876500002" && m.text?.body.includes(later.when)));
ok("move: the customer gets the new time", newMsg, sent.filter((m) => m.to === "919876500002"));
const arunRows = (await bookings()).filter((b) => b.bookedName === "Arun Mehta");
ok("move: still one booking, at the new time", arunRows.length === 1 && arunRows[0].confirmation === moved.confirmation, arunRows);

// ---------- when WhatsApp can't deliver ----------
const failCall = await ring(owner, agentId, "+919876509999");
await open(failCall.callId);
const failOut = await tool(failCall.callId, "book_service_pickup", { slot_id: arunSlots[6].id, address: "9 Fail Street" });
ok("failure: the booking still stands", failOut.booked === true, failOut);
const failRow = await waitFor(async () => {
  const b = (await bookings()).find((x) => x.confirmation === failOut.confirmation);
  return b?.pickup?.whatsapp.status === "failed" ? b : null;
});
ok("failure: the dashboard shows it failed and why", /not a valid WhatsApp user/.test(failRow?.pickup?.whatsapp.detail ?? ""), failRow);

const noChannelCall = await ring(B2.c, B2.agentId, "+919876500001");
const noChannelSlots = await open(noChannelCall.callId);
const noChannel = await tool(noChannelCall.callId, "book_service_pickup", { slot_id: noChannelSlots[0].id, address: "1 Rival Road", name: "Priya", vehicle: "Honda City" });
ok("no channel: the AI is told not to promise WhatsApp", noChannel.booked === true && noChannel.whatsapp === "not_available" && /Don't promise/.test(noChannel.note), noChannel);
ok("no drivers: the AI is told not to name one", noChannel.driver === null && /don't name one/.test(noChannel.note), noChannel);

// ---------- import ----------
const csv = `Name,Phone,Make,Model,Year,Registration,Last service date,Work done
Imran Khan,+919876500021,Toyota,Innova,2018,GJ05AA0001,${isoDaysAgo(30)},Brake pads
Imran Khan,+919876500021,Toyota,Innova,2018,GJ05AA0001,${isoDaysAgo(200)},Oil change
No Code,9876500022,Ford,Figo,2017,GJ05AA0002,,
Bad Date,+919876500023,Ford,Figo,2017,GJ05AA0003,02/08/2026,Oil change`;
const imported = await owner.call("service", "importVehicles", { text: csv });
ok("import: vehicles and history come in", imported.result?.vehicles === 2 && imported.result?.records === 2, imported);
ok("import: problem rows are counted, not silently lost", imported.result?.missingCountryCode === 1 && imported.result?.badDates === 1, imported);
const reimport = await owner.call("service", "importVehicles", { text: csv });
ok("import: the same file twice adds nothing", reimport.result?.vehicles === 0 && reimport.result?.records === 0, reimport);
const imranCall = await ring(owner, agentId, "+919876500021");
ok("import: an imported customer is recognised", /Imran/.test(imranCall.greeting), imranCall);
ok("import: and their latest service is the one used", /last serviced .*Brake pads/.test((await session(imranCall.callId)).instructions));

// ---------- removing a customer ----------
await owner.call("contacts", "remove", refused);
ok("removal: the customer's data goes", (await owner.call("service", "customer", refused)).result?.length === 0);
ok("removal: their booking stays, with its copy of the vehicle", (await bookings()).find((b) => b.confirmation === failOut.confirmation)?.pickup?.vehicle.includes("Nexon"));

// ---------- the real conversation, through the real model ----------
if (process.env.SKIP_MODEL) {
  console.log("SKIP  the conversation through the real model (SKIP_MODEL)");
} else {
  const fresh = await workspaceWithCustomer();
  const transcript = await converse(fresh, [
    "I need to service my car. Can you arrange pickup tomorrow morning?",
    "The earliest one is fine. Pick it up from 14 Market Road, Ahmedabad.",
    "Yes please, go ahead and book it.",
    "Yes, that's right. Please confirm it.",
  ]);
  const said = transcript.filter((t) => t.role === "assistant").map((t) => t.content).join(" ");
  console.log("\n--- returning customer ---");
  for (const t of transcript) console.log(`${t.role === "user" ? "Caller" : "Azentoo"}: ${t.content}`);
  ok("AI: welcomes the customer back", /welcome back/i.test(said) && /Rina/.test(said), said);
  ok("AI: mentions the last service, correctly", /Skoda Slavia/.test(said) && /(3|three) months/i.test(said), said);
  ok("AI: checks the schedule", transcript.traces.includes("list_slots"), transcript.traces);
  ok("AI: books the pickup with the tool", transcript.traces.includes("book_service_pickup"), transcript.traces);
  const row2 = await waitFor(async () => {
    const b = (await fresh.c.call("outcomes", "bookings")).result?.[0];
    return b?.pickup?.whatsapp.status === "sent" ? b : null;
  }, 12000);
  ok("AI: the booking reached the dashboard", row2?.bookedName && /Market Road/.test(row2?.pickup?.address ?? ""), row2);
  ok("AI: the booking has the right vehicle and a driver", /Skoda Slavia/.test(row2?.pickup?.vehicle ?? "") && row2?.pickup?.driverId, row2);
  const tomorrow = new Date(Date.now() + 864e5).toLocaleDateString("en-GB", { timeZone: ZONE, day: "numeric", month: "short" });
  ok("AI: the booking is for tomorrow morning", row2?.label.includes(tomorrow) && /(09|10|11):00/.test(row2?.label ?? ""), row2);
  ok("AI: the WhatsApp confirmation went out", sent.some((m) => m.to === "919876500031"), sent.map((m) => m.to));

  const newCaller = await converse(fresh, ["Hi, I need to get my car serviced tomorrow."], "+919876500099");
  const newSaid = newCaller.filter((t) => t.role === "assistant").map((t) => t.content).join(" ");
  console.log("\n--- unknown caller ---");
  for (const t of newCaller) console.log(`${t.role === "user" ? "Caller" : "Azentoo"}: ${t.content}`);
  ok("AI: doesn't claim to know an unknown caller", !/welcome back|your (last|previous) service|service record/i.test(newSaid), newSaid);
}

async function workspaceWithCustomer() {
  const w = await workspace("demo");
  const rina = await addContact(w.c, "Rina Patel", "+919876500031");
  const slavia = await addVehicle(w.c, rina, "Skoda", "Slavia", "2022", "GJ01ZZ9090");
  await w.c.call("service", "saveRecord", { vehicleId: slavia, date: isoDaysAgo(92), work: "Full service" });
  await w.c.call("service", "saveDriver", { agentId: w.agentId, name: "Ravi" });
  await w.c.call("tools", "saveMessaging", { kind: "whatsapp", label: "WhatsApp", config: { phoneNumberId: "777", token: "demo-token" } });
  console.log(`\nKept for a look at the dashboard: ${w.email} / password123`);
  return w;
}

/** Continue a rung-in call turn by turn, as the phone fallback does. Stops once the pickup is booked. */
async function converse(w, lines, from = "+919876500031") {
  const rung = await ring(w.c, w.agentId, from);
  const messages = [{ role: "assistant", content: rung.greeting }];
  const transcript = [...messages];
  transcript.traces = [];
  for (const line of lines) {
    messages.push({ role: "user", content: line });
    transcript.push({ role: "user", content: line });
    const x = await w.c.call("demo", "reply", { agentId: w.agentId, conversationId: rung.conversationId, speak: false, messages });
    if (!x.result?.ok) {
      ok("AI: answers", false, x);
      break;
    }
    messages.push({ role: "assistant", content: x.result.text });
    transcript.push({ role: "assistant", content: x.result.text });
    transcript.traces.push(...x.result.traces.map((t) => t.name));
    if (transcript.traces.includes("book_service_pickup") && x.result.traces.some((t) => t.name === "book_service_pickup" && t.result.includes('"booked":true'))) break;
  }
  return transcript;
}

stub.close();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

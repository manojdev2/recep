// End-to-end check of a live call through the relay: the opening line, tool replies and hanging up.
//
//   npm run test:calls
//
// Needs no keys, phone or running app. It starts its own server on a throwaway store (PORT, default
// 3110; set PROD=1 after a build to skip compiling), plays the carrier, and stands in for OpenAI.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 3110);
const MODEL_PORT = PORT + 1000;
const B = `http://127.0.0.1:${PORT}`;
const PUBLIC = "https://calls.example.com"; // live calls need a public address; nothing is sent there
const SECRET = "call-check";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "azentoo-calls-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const ok = (name, cond, detail = "") => {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  — ${JSON.stringify(detail)?.slice(0, 400)}`}`);
};

// ---------- a stand-in for OpenAI Realtime ----------
// Like the real one, it refuses a response while another is running.
const models = [];
const wss = new WebSocketServer({ port: MODEL_PORT, host: "127.0.0.1" });
wss.on("connection", (ws) => {
  const m = { got: [], refused: 0, active: false, onCreate: null };
  m.send = (e) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(e));
  m.begin = () => {
    m.active = true;
    m.send({ type: "response.created" });
  };
  m.audio = (ms) => m.send({ type: "response.output_audio.delta", delta: Buffer.alloc(ms * 8, 255).toString("base64") });
  m.end = () => {
    m.active = false;
    m.send({ type: "response.done" });
  };
  m.tool = (name, args) => m.send({ type: "response.function_call_arguments.done", name, call_id: "c1", arguments: JSON.stringify(args) });
  ws.on("message", (raw) => {
    const e = JSON.parse(raw.toString());
    m.got.push(e);
    if (e.type !== "response.create") return;
    if (m.active) {
      m.refused++;
      return m.send({ type: "error", error: { message: "Conversation already has an active response in progress" } });
    }
    m.begin();
    m.audio(200);
    m.end();
  });
  models.push(m);
});

let server;
async function start() {
  server = spawn(process.execPath, ["server.mjs", ...(process.env.PROD ? ["--prod"] : [])], {
    env: { ...process.env, DATABASE_URL: "", DATA_DIR: dir, DEMO_MODE: "false", PORT: String(PORT), HOST: "127.0.0.1", APP_URL: PUBLIC, VOICE_SKIP_SIGNATURES: "true", VOICE_RELAY_SECRET: SECRET, OPENAI_API_KEY: "sk-stand-in", XAI_API_KEY: "", REALTIME_WS_BASE: `ws://127.0.0.1:${MODEL_PORT}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120 && server.exitCode === null; i++) {
    const h = await fetch(`${B}/api/health`).then((r) => r.json()).catch(() => null);
    if (h?.store === "file") return;
    if (h) throw new Error(`Refusing to run against ${h.store}.`);
    await sleep(500);
  }
  throw new Error(`The server did not start.\n${log.slice(-1500)}`);
}
const stop = () => new Promise((r) => (server.exitCode !== null ? r() : (server.once("exit", r), server.kill())));
const readDb = () => JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8"));

/** Ring one call as the carrier. */
async function dial(id) {
  const n = models.length;
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/voice/stream`);
  const c = { ws, closed: 0, id };
  ws.on("close", () => (c.closed = Date.now()));
  await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
  const token = crypto.createHmac("sha256", SECRET).update(id).digest("base64url").slice(0, 32);
  ws.send(JSON.stringify({ event: "start", start: { streamSid: `MZ${id}`, customParameters: { call: id, token } } }));
  for (let i = 0; i < 100 && !(models[n]?.got.length >= 2); i++) await sleep(100);
  c.model = models[n];
  if (!c.model) throw new Error(`No model session for ${id}`);
  await sleep(100);
  return c;
}
const creates = (c) => c.model.got.filter((e) => e.type === "response.create");

try {
  await start();
  let cookie = "";
  const post = async (p, body) => {
    const res = await fetch(B + p, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return res.json();
  };
  await post("/api/auth/sign-up", { name: "Caller", email: "calls@example.com", password: "password123" });
  const agentId = (await post("/api/fn/agents/create", { templateKey: "present" })).result?.id;
  const ids = [];
  for (let i = 0; i < 9; i++) ids.push((await post("/api/fn/calling/ringIn", { agentId, from: `+1415555010${i}` })).result?.callId);
  ok("setup: receptionist and calls", agentId && ids.every(Boolean), { agentId, ids });
  await sleep(600);
  await stop();

  // Placing an outbound call needs a real carrier, so turn some of these into outbound ones on disk.
  const d = readDb();
  const FIRST = "Hi, this is Maya from Travel AI.";
  const agent = d.agents.find((a) => a.id === agentId);
  agent.greeting = "Thanks for calling.";
  agent.callConfig.outboundFirstMessage = FIRST;
  agent.callConfig.transferNumber = "+1 (415) 555-0199";
  d.agentTools.push({ id: "tool_transfer", agentId, toolKey: "transfer_human", enabled: true, config: {}, createdAt: new Date().toISOString() });
  const phoneId = "num_check"; // no credentials, so a call that passes every check stops before Twilio
  d.phoneNumbers.push({ id: phoneId, userId: agent.userId, e164: "+14155550100", label: "", provider: "twilio", smsEnabled: false, agentId, sipUri: null, status: "active", secret: null, providerSid: null, createdAt: new Date().toISOString() });
  for (const call of d.calls) {
    if (!ids.includes(call.id)) continue;
    call.live = true;
    call.disposition = "";
    call.direction = call.id === ids[0] ? "inbound" : "outbound";
    call.phoneId = phoneId;
    if (call.direction === "outbound") [call.fromE164, call.toE164] = ["+14155550100", call.fromE164];
  }
  fs.writeFileSync(path.join(dir, "db.json"), JSON.stringify(d));
  await start();

  const calls = [];
  for (const id of ids) calls.push(await dial(id)); // one at a time, so each is matched to its model session
  const form = async (p, body = {}) => (await fetch(B + p, { method: "POST", body: new URLSearchParams(body) })).text();
  const after = (id, query = "", body) => form(`/api/voice/after?call=${id}${query}`, body);
  const said = (c) => creates(c)[0]?.response?.instructions ?? "";
  ok("inbound: opens with the greeting", said(calls[0]).includes("Thanks for calling."), said(calls[0]));
  ok("outbound: opens with the outbound first line", said(calls[1]).includes(FIRST), said(calls[1]));
  const session = calls[1].model.got.find((e) => e.type === "session.update")?.session;
  ok("the model can end the call", session?.tools?.some((t) => t.name === "end_call"), session?.tools);

  await Promise.all([
    (async () => {
      const c = calls[1];
      c.model.begin();
      c.model.audio(2000);
      const heardBy = Date.now() + 2000;
      c.model.tool("end_call", { reason: "not interested" });
      c.model.end();
      for (let i = 0; i < 60 && !c.closed; i++) await sleep(100);
      ok("end_call: hangs up", c.closed);
      ok("end_call: the goodbye is heard in full first", c.closed >= heardBy, c.closed - heardBy);
      ok("end_call: no extra goodbye", creates(c).length === 1, creates(c));
    })(),
    (async () => {
      const c = calls[2];
      c.model.begin();
      c.model.tool("end_call", { reason: "finished" });
      await sleep(300);
      c.model.end();
      for (let i = 0; i < 60 && !c.closed; i++) await sleep(100);
      ok("silent end_call: says goodbye, then hangs up", c.closed && creates(c).length === 2 && c.model.refused === 0, { closed: c.closed, creates: creates(c), refused: c.model.refused });
    })(),
    (async () => {
      const c = calls[3];
      c.model.begin();
      c.model.audio(2000);
      c.model.tool("end_call", { reason: "finished" });
      c.model.end();
      await sleep(500);
      c.model.send({ type: "input_audio_buffer.speech_started" });
      await sleep(4000);
      ok("speaking over the goodbye keeps the call", !c.closed);
      c.ws.close();
    })(),
    (async () => {
      const c = calls[4];
      c.model.begin();
      c.model.audio(100);
      c.model.tool("capture_lead", { name: "Ravi", interest: "Travel AI" });
      await sleep(800); // the tool answers while this response is still running
      ok("tool reply waits for the running response", creates(c).length === 1 && c.model.refused === 0, { refused: c.model.refused });
      c.model.end();
      await sleep(400);
      ok("tool reply: the model is then asked to speak", creates(c).length === 2 && !c.closed, creates(c));
      c.ws.close();
    })(),
    (async () => {
      const c = calls[5];
      await sleep(3000);
      ok("an ordinary call stays open", !c.closed);
      c.ws.close();
    })(),
    (async () => {
      const c = calls[6];
      c.model.begin();
      c.model.audio(1500);
      c.model.tool("transfer_human", { brief: "Wants a quote", destination: "+19005550123" });
      c.model.end();
      await sleep(400);
      c.model.send({ type: "input_audio_buffer.speech_started" }); // "OK, thanks"
      for (let i = 0; i < 60 && !c.closed; i++) await sleep(100);
      ok("transfer: the receptionist leaves the line", c.closed);
      const xml = await after(c.id);
      ok("transfer: rings the owner's number, from your line", /<Dial [^>]*callerId="\+14155550100"[^>]*>\+14155550199<\/Dial>/.test(xml), xml);
      ok("transfer: rings once", !(await after(c.id)).includes("<Dial"));
      ok("transfer: answered, so hang up afterwards", !/<Say|<Play/.test(await after(c.id, "&dialed=1", { DialCallStatus: "completed" })));
      ok("transfer: nobody picked up, so say so", /<Say|<Play/.test(await after(c.id, "&dialed=1", { DialCallStatus: "no-answer" })));
    })(),
    (async () => {
      const c = calls[7];
      c.model.begin();
      c.model.audio(100);
      c.model.tool("end_call", { reason: "do not call" });
      c.model.end();
      for (let i = 0; i < 60 && !c.closed; i++) await sleep(100);
      const xml = await after(c.id);
      ok("an ended call is hung up, not transferred", c.closed && xml.includes("<Hangup/>") && !xml.includes("<Dial"), xml);
    })(),
  ]);
  calls[0].ws.close();
  const answered = await form(`/api/voice/answer?call=${ids[8]}`);
  ok("the carrier is told where to go after the stream", /<\/Connect><Redirect[^>]*>https:\/\/calls\.example\.com\/api\/voice\/after\?call=/.test(answered), answered);

  // ---------- who may be called, and when ----------
  const place = async (to) => (await post("/api/fn/calling/place", { agentId, to })).error ?? "";
  const hours = (from, to) => post("/api/fn/agents/update", { id: agentId, callConfig: { ...agent.callConfig, callingWindowStart: from, callingWindowEnd: to } });
  const PASSED = /credentials for this number are missing/;
  await post("/api/fn/hours/setTimeZone", { timeZone: "UTC" });
  const h = new Date().getUTCHours();
  const hh = (n) => `${String((h + n) % 24).padStart(2, "0")}:00`;
  await hours(hh(2), hh(3));
  let e = await place("+14155550170");
  ok("hours: a call outside them is refused", /calling hours/.test(e), e);
  await hours("00:00", "24:00");
  e = await place("+14155550170");
  ok("hours: a call inside them goes ahead", PASSED.test(e), e);
  e = await place("+14155550107");
  ok("do not call: asking on a call blocks the number", /do not call/.test(e), e);
  const saved = await post("/api/fn/contacts/save", { name: "Asha", e164: "+14155550171", dnc: true });
  e = await place("+14155550171");
  ok("do not call: a contact marked in the app is refused", /do not call/.test(e), e);
  await post("/api/fn/contacts/save", { id: saved.result?.id, name: "Asha", e164: "+14155550171" });
  e = await place("+14155550171");
  ok("do not call: editing other details keeps the mark", /do not call/.test(e), e);
  await post("/api/fn/contacts/save", { id: saved.result?.id, name: "Asha", e164: "+14155550171", dnc: false });
  e = await place("+14155550171");
  ok("do not call: clearing the mark allows the call", PASSED.test(e), e);
  await sleep(800);
  const stored = readDb();
  ok("the reason is saved on the call", stored.calls.find((c) => c.id === ids[1])?.disposition === "not interested", stored.calls.find((c) => c.id === ids[1]));
  ok("the lead is saved", stored.leads.some((l) => l.name === "Ravi"));
} catch (e) {
  ok("ran to the end", false, e.message);
} finally {
  await stop();
  wss.close();
  for (const c of wss.clients) c.terminate();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);

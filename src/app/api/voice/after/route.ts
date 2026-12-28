import { db, save } from "@/server/db";
import { getSetting } from "@/server/settings";
import { dialTeammate, say } from "@/server/telephony/twiml";
import { formParams, phoneCreds, plivoValid, signaturesRequired, twilioValid, xml, xmlEscape } from "@/server/telephony/voice";

const MISSED = "Sorry, nobody could pick up just now. The team has your message.";

/** Twilio and Plivo: the receptionist left the line, or the teammate it rang has finished. */
export async function POST(req: Request) {
  const p = await formParams(req);
  const url = new URL(req.url);
  const data = db();
  const call = data.calls.find((c) => c.id === url.searchParams.get("call"));
  if (!call) return xml("<Hangup/>");
  const phone = data.phoneNumbers.find((n) => n.id === call.phoneId);
  const provider = phone?.provider === "plivo" ? "plivo" : "twilio";
  const creds = phoneCreds(phone);
  const signed = provider === "plivo" ? plivoValid(req, p, creds?.authToken || getSetting("PLIVO_AUTH_TOKEN")) : twilioValid(req, p, creds?.token);
  if (signaturesRequired() && !signed) return new Response("Invalid signature", { status: 403 });

  if (url.searchParams.get("dialed")) {
    if (/^(completed|answered)$/.test(p.DialCallStatus ?? p.DialStatus ?? "")) return xml("<Hangup/>");
    call.disposition = "transfer missed";
    save();
    const agent = data.agents.find((a) => a.id === call.agentId);
    const spoken = provider === "plivo" || !agent ? `<${provider === "plivo" ? "Speak" : "Say"}>${xmlEscape(MISSED)}</${provider === "plivo" ? "Speak" : "Say"}>` : await say(agent, MISSED);
    return xml(`${spoken}<Hangup/>`);
  }
  if (!call.transferTo) return xml("<Hangup/>");
  const to = call.transferTo;
  call.transferTo = null;
  save();
  return xml(dialTeammate(call, to, provider));
}

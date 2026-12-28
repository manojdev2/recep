import "server-only";
import { recordProviderEvent } from "./ai";
import { RpcError } from "./rpc";

/** WHATSAPP_API_BASE exists so the automated checks can point at a local stand-in for Meta. */
const graphBase = () => (process.env.WHATSAPP_API_BASE || "https://graph.facebook.com/v20.0").replace(/\/$/, "");

async function post(cfg: Record<string, string>, payload: Record<string, unknown>) {
  const started = Date.now();
  const res = await fetch(`${graphBase()}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
    signal: AbortSignal.timeout(15_000),
  });
  recordProviderEvent("whatsapp", "send", res.ok, Date.now() - started, res.ok ? null : String(res.status));
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new RpcError(err.error?.message ?? `WhatsApp answered ${res.status}.`);
  }
}

const recipient = (to: string) => to.replace(/[^\d]/g, "");

/** Free text. Meta only delivers this inside the 24 hours after the customer last messaged the business. */
export function sendWhatsApp(cfg: Record<string, string>, to: string, body: string) {
  return post(cfg, { to: recipient(to), type: "text", text: { body } });
}

/** An approved template: what Meta requires to message a customer first. */
export function sendWhatsAppTemplate(cfg: Record<string, string>, to: string, name: string, language: string, params: string[]) {
  return post(cfg, {
    to: recipient(to),
    type: "template",
    template: {
      name,
      language: { code: language },
      components: [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }],
    },
  });
}

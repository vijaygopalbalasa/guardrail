// The Vercel function behind /api/sandbox (sandbox/copy-to-site.mjs puts it in the site as api/sandbox.mjs).
// Keys come only from the environment: SANDBOX_OWNER_SECRET and SANDBOX_AGENT_SECRET (base64 of the 64-byte secret).
// SANDBOX_RPC_URL may point at another devnet RPC; the server checks the genesis hash and refuses anything but devnet.
import { createSandbox } from "./handler.mjs";

let sandbox = null;
const get = () => (sandbox ??= createSandbox({
  ownerSecret: process.env.SANDBOX_OWNER_SECRET,
  agentSecret: process.env.SANDBOX_AGENT_SECRET,
  rpcUrl: process.env.SANDBOX_RPC_URL || undefined,
}));

export const GET = (request) => get().handle(request);
export const POST = (request) => get().handle(request);

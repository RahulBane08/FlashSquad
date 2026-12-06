import { sendItem } from "../../server/serverless-desk.mjs";
import { desk } from "../../server/vercel-instance.mjs";

export default async function handler(request, response) {
  const id = new URL(request.url, "http://localhost").pathname.split("/").pop();
  sendItem(request, response, /^84532-0x[0-9a-f]{64}-\d+$/i.test(id) ? await desk.capture(id) : null);
}

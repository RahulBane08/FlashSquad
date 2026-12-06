import { sendItem } from "../server/serverless-desk.mjs";
import { desk } from "../server/vercel-instance.mjs";

export default async function handler(request, response) {
  sendItem(request, response, await desk.desk());
}

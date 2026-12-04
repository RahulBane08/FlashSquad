import { normalize } from "viem/ens";

export const agentRoles = Object.freeze({
  scout: "Compares liquidation routes on the same starting state.",
  risk: "Reviews the selected route and signs its minimum surplus.",
  exec: "Submits the signed liquidation through a governed account.",
});

export async function resolveAgentDirectory(client, namespace) {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  return Object.fromEntries(await Promise.all(Object.keys(agentRoles).map(async (role) => {
    const name = normalize(`${role}.${namespace}`);
    const [address, context, web] = await Promise.all([
      client.getEnsAddress({ name, blockNumber }),
      client.getEnsText({ name, key: "agent-context", blockNumber }),
      client.getEnsText({ name, key: "agent-endpoint[web]", blockNumber }),
    ]);
    return [role, { name, address, context, web }];
  })));
}

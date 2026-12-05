import { getAddress, parseAbi } from "viem";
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

const recipientsAbi = parseAbi(["function recipients() view returns (address scout, address risk, address executor, address treasury)"]);

// Refuse to run unless each agent's ENS name resolves to the address the executor pays.
export async function verifyAgentIdentity({ ensClient, client, executor, namespace }) {
  const [directory, [scout, risk, exec]] = await Promise.all([
    resolveAgentDirectory(ensClient, namespace),
    client.readContract({ address: executor, abi: recipientsAbi, functionName: "recipients" }),
  ]);
  const paid = { scout, risk, exec };
  for (const role of Object.keys(agentRoles)) {
    const { name, address } = directory[role];
    if (!address || getAddress(address) !== getAddress(paid[role])) {
      throw new Error(`${name} resolves to ${address ?? "nothing"}, but the executor pays ${role} at ${paid[role]}`);
    }
  }
  return directory;
}

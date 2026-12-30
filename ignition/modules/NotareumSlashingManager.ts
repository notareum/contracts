import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `slashing` is the contract at the proxy's address.
export default buildModule("SlashingManagerModule", (m) => {
  const nota = m.getParameter("nota");
  const staking = m.getParameter("staking");
  const burnAddress = m.getParameter("burnAddress");
  const accessManager = m.getParameter("accessManager");
  const implementation = m.contract("NotareumSlashingManager", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [nota, staking, burnAddress, accessManager]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const slashing = m.contractAt("NotareumSlashingManager", proxy);
  return { slashing, proxy, implementation };
});

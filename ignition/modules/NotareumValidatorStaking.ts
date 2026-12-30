import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `staking` is the contract at the proxy's address.
export default buildModule("ValidatorStakingModule", (m) => {
  const nota = m.getParameter("nota");
  const accessManager = m.getParameter("accessManager");
  const implementation = m.contract("NotareumValidatorStaking", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [nota, accessManager]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const staking = m.contractAt("NotareumValidatorStaking", proxy);
  return { staking, proxy, implementation };
});

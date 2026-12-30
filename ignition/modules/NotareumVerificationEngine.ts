import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `engine` is the contract at the proxy's address.
export default buildModule("VerificationEngineModule", (m) => {
  const nota = m.getParameter("nota");
  const registry = m.getParameter("registry");
  const staking = m.getParameter("staking");
  const feeManager = m.getParameter("feeManager");
  const accessManager = m.getParameter("accessManager");
  const implementation = m.contract("NotareumVerificationEngine", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [nota, registry, staking, feeManager, accessManager]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const engine = m.contractAt("NotareumVerificationEngine", proxy);
  return { engine, proxy, implementation };
});

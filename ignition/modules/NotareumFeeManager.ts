import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `feeManager` is the contract at the proxy's address.
export default buildModule("FeeManagerModule", (m) => {
  const nota = m.getParameter("nota");
  const burnAddress = m.getParameter("burnAddress");
  const treasury = m.getParameter("treasury");
  const accessManager = m.getParameter("accessManager");
  const implementation = m.contract("NotareumFeeManager", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [nota, burnAddress, treasury, accessManager]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const feeManager = m.contractAt("NotareumFeeManager", proxy);
  return { feeManager, proxy, implementation };
});

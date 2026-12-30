import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `nota` is the contract at the proxy's address.
export default buildModule("NOTATokenModule", (m) => {
  const accessManager = m.getParameter("accessManager");
  const initialHolder = m.getParameter("initialHolder");
  const implementation = m.contract("NotareumNOTAToken", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [accessManager, initialHolder]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const nota = m.contractAt("NotareumNOTAToken", proxy);
  return { nota, proxy, implementation };
});

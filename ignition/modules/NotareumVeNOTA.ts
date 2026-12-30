import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `veNota` is the contract at the proxy's address.
export default buildModule("VeNOTAModule", (m) => {
  const nota = m.getParameter("nota");
  const accessManager = m.getParameter("accessManager");
  const implementation = m.contract("NotareumVeNOTA", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [nota, accessManager]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const veNota = m.contractAt("NotareumVeNOTA", proxy);
  return { veNota, proxy, implementation };
});

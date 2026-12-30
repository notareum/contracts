import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// An implementation behind a UUPS proxy. `registry` is the contract at the proxy's address.
export default buildModule("NotaRegistryModule", (m) => {
  const nota = m.getParameter("nota");
  const aliasFee = m.getParameter("aliasFee");
  const feeCollector = m.getParameter("feeCollector");
  const accessManager = m.getParameter("accessManager");
  const implementation = m.contract("NotareumNotaRegistry", [], { id: "Implementation" });
  const initialize = m.encodeFunctionCall(implementation, "initialize", [nota, aliasFee, feeCollector, accessManager]);
  const proxy = m.contract("ERC1967Proxy", [implementation, initialize]);
  const registry = m.contractAt("NotareumNotaRegistry", proxy);
  return { registry, proxy, implementation };
});
